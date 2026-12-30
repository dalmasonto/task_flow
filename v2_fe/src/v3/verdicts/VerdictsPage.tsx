/// #TSK1645: Verdict Inbox (live vs orphaned asks with one-tap actions) +
/// Recovery Brief (with one-click Release to Ready). Full-width left-to-right.
import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { AlertTriangleIcon, CheckCircle2Icon, CheckIcon, ClockIcon, RefreshCwIcon, RotateCcwIcon, ShieldAlertIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

import { decideApproval } from "../agents/approvals-api"
import { ackCalendarEvent, snoozeCalendarEvent } from "../calendar/calendar-api"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import {
  cancelVerdictPrompt,
  cancelVerdictReviewRequest,
  fetchRecoveryBrief,
  fetchVerdictInbox,
  releaseOrphanedTask,
  type RecoveryBrief,
  type VerdictInbox,
  type VerdictItem,
} from "./verdicts-api"

function formatAge(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.floor(seconds))}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86400)}d`
}

function VerdictRow({
  item,
  busy,
  onAct,
}: {
  item: VerdictItem
  busy: boolean
  onAct: (label: string, key: string, fn: () => Promise<unknown>) => void
}) {
  const taskId = item.task_id ?? item.linked_task_id
  const agentId = item.agent_id ?? item.owner_agent_id
  const link = taskId ? `/tasks/${taskId}` : agentId ? `/agents/${agentId}` : item.channel_id ? `/chat/${item.channel_id}` : null
  const label = item.title || item.summary || item.target_ref || `${item.kind} #${item.id}`
  const itemKey = `${item.kind}-${item.subkind ?? "item"}-${item.id}`
  const projectId = item.project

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
      <div className="flex flex-wrap items-center gap-1.5">
        {item.kind === "approval" && projectId != null ? (
          <>
            <Button size="sm" disabled={busy} onClick={() => onAct("Approval granted.", itemKey, () => decideApproval(projectId, item.id, true))}>
              <CheckIcon className="size-3.5" />
              Approve
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct("Approval denied.", itemKey, () => decideApproval(projectId, item.id, false))}>
              <XIcon className="size-3.5" />
              Deny
            </Button>
          </>
        ) : null}
        {item.kind === "overdue_event" && item.subkind === "calendar_event" && projectId != null ? (
          <>
            <Button size="sm" disabled={busy} onClick={() => onAct("Event acknowledged.", itemKey, () => ackCalendarEvent(projectId, item.id))}>
              <CheckCircle2Icon className="size-3.5" />
              Ack
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct("Snoozed 15m.", itemKey, () => snoozeCalendarEvent(projectId, item.id, 15))}>
              <ClockIcon className="size-3.5" />
              Snooze 15m
            </Button>
          </>
        ) : null}
        {item.kind === "prompt" ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct("Prompt cancelled.", itemKey, () => cancelVerdictPrompt(item.id))}>
            <XIcon className="size-3.5" />
            Cancel
          </Button>
        ) : null}
        {item.kind === "review_request" ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct("Review request cancelled.", itemKey, () => cancelVerdictReviewRequest(item.id))}>
            <XIcon className="size-3.5" />
            Cancel
          </Button>
        ) : null}
        {link ? (
          <Button variant="ghost" size="sm" nativeButton={false} render={<Link to={link} />}>
            Open
          </Button>
        ) : null}
      </div>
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
  const [busyKey, setBusyKey] = useState<string | null>(null)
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

  const act = useCallback(
    async (successMsg: string, key: string, fn: () => Promise<unknown>) => {
      setBusyKey(key)
      try {
        await fn()
        toast.success(successMsg)
        await load()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Action failed")
      } finally {
        setBusyKey(null)
      }
    },
    [load],
  )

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
                    verdicts.orphaned.map((item) => (
                      <VerdictRow
                        key={`${item.kind}-${item.subkind ?? "item"}-${item.id}`}
                        item={item}
                        busy={busyKey === `${item.kind}-${item.subkind ?? "item"}-${item.id}`}
                        onAct={(msg, k, fn) => void act(msg, k, fn)}
                      />
                    ))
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
                    verdicts.live.map((item) => (
                      <VerdictRow
                        key={`${item.kind}-${item.subkind ?? "item"}-${item.id}`}
                        item={item}
                        busy={busyKey === `${item.kind}-${item.subkind ?? "item"}-${item.id}`}
                        onAct={(msg, k, fn) => void act(msg, k, fn)}
                      />
                    ))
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
                  {recovery.orphaned_in_progress_tasks.map((t) => {
                    const key = `task-${t.id}`
                    return (
                      <div key={t.id} className="rounded-xl border border-border bg-card px-4 py-3">
                        <div className="flex items-center justify-between gap-2">
                          <Link to={`/tasks/${t.id}`} className="font-mono text-xs text-muted-foreground hover:text-foreground">
                            #TSK{t.id}
                          </Link>
                          <Badge variant="outline" className="text-[11px]">{t.reason}</Badge>
                        </div>
                        <Link to={`/tasks/${t.id}`} className="mt-1 block text-sm font-medium hover:underline">
                          {t.title}
                        </Link>
                        <div className="mt-2.5 flex items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyKey === key}
                            onClick={() => void act(`Released #TSK${t.id} to Ready.`, key, () => releaseOrphanedTask(t.id))}
                          >
                            <RotateCcwIcon className="size-3.5" />
                            Release to Ready
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </section>
                <section className="space-y-2.5">
                  <h2 className="text-sm font-semibold">Overdue calendar events</h2>
                  {recovery.overdue_calendar_events.map((ev) => (
                    <div key={ev.id} className="rounded-xl border border-border bg-card px-4 py-3">
                      <Link to="/calendar" className="text-sm font-medium hover:underline">
                        {ev.title}
                      </Link>
                      <p className="mt-1 text-xs text-muted-foreground">Overdue by {formatAge(ev.overdue_seconds)}</p>
                      {projectId ? (
                        <div className="mt-2.5 flex items-center gap-1.5">
                          <Button
                            size="sm"
                            disabled={busyKey === `ev-${ev.id}`}
                            onClick={() => void act("Event acknowledged.", `ev-${ev.id}`, () => ackCalendarEvent(projectId, ev.id))}
                          >
                            <CheckCircle2Icon className="size-3.5" />
                            Ack
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyKey === `ev-${ev.id}`}
                            onClick={() => void act("Snoozed 15m.", `ev-${ev.id}`, () => snoozeCalendarEvent(projectId, ev.id, 15))}
                          >
                            <ClockIcon className="size-3.5" />
                            Snooze 15m
                          </Button>
                        </div>
                      ) : null}
                    </div>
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
