/// Unified Agents Calendar page (#TSK1639): shows auto-generated, human-created,
/// and agent-created events for the project — full-width left-to-right layout.
import { useCallback, useEffect, useState } from "react"
import {
  AlertTriangleIcon,
  BellIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  ClockIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RepeatIcon,
  UserIcon,
  XCircleIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

import { StateView } from "../components/state-view"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import {
  ackCalendarEvent,
  cancelCalendarEvent,
  createCalendarEvent,
  getCalendarAgenda,
  listCalendarEvents,
  runNowCalendarEvent,
  snoozeCalendarEvent,
  type CalendarAgenda,
  type CalendarEvent,
  type CalendarEventStatus,
  type CalendarOwnerKind,
  type CalendarRecurrenceKind,
} from "./calendar-api"

function statusBadge(status: CalendarEventStatus) {
  switch (status) {
    case "overdue":
      return (
        <Badge variant="outline" className="gap-1 border-destructive/30 bg-destructive/10 text-destructive">
          <AlertTriangleIcon className="size-3" />
          Overdue
        </Badge>
      )
    case "delivered":
      return (
        <Badge variant="outline" className="gap-1 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400">
          <BellIcon className="size-3" />
          Delivered
        </Badge>
      )
    case "acknowledged":
      return (
        <Badge variant="outline" className="gap-1 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
          <CheckCircle2Icon className="size-3" />
          Acknowledged
        </Badge>
      )
    case "snoozed":
      return (
        <Badge variant="secondary" className="gap-1">
          <ClockIcon className="size-3" />
          Snoozed
        </Badge>
      )
    case "cancelled":
      return (
        <Badge variant="secondary" className="gap-1 text-muted-foreground">
          <XCircleIcon className="size-3" />
          Cancelled
        </Badge>
      )
    default:
      return (
        <Badge variant="outline" className="gap-1">
          <CalendarClockIcon className="size-3" />
          Scheduled
        </Badge>
      )
  }
}

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

export function CalendarPage() {
  const { live, activeProject } = useWorkspace()
  const projectId = live?.project.id ?? activeProject?.id ?? null
  const agents = live?.agents ?? []

  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [agenda, setAgenda] = useState<CalendarAgenda | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<"all" | CalendarOwnerKind>("all")
  const [showClosed, setShowClosed] = useState(false)
  const [closingNotes, setClosingNotes] = useState<Record<number, string>>({})

  // Create form
  const [showCreate, setShowCreate] = useState(false)
  const [title, setTitle] = useState("")
  const [note, setNote] = useState("")
  const [inMinutes, setInMinutes] = useState("15")
  const [targetAgentId, setTargetAgentId] = useState<string>("")
  const [recurrence, setRecurrence] = useState<CalendarRecurrenceKind>("none")
  const [intervalMinutes, setIntervalMinutes] = useState("60")
  const [repeatUntilAck, setRepeatUntilAck] = useState("")
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    setError(null)
    try {
      const [rows, ag] = await Promise.all([
        listCalendarEvents(Number(projectId), {
          owner_kind: ownerFilter === "all" ? undefined : ownerFilter,
          include_closed: showClosed,
          limit: 100,
        }),
        getCalendarAgenda(Number(projectId)),
      ])
      setEvents(rows)
      setAgenda(ag)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load calendar.")
    } finally {
      setLoading(false)
    }
  }, [projectId, ownerFilter, showClosed])

  useEffect(() => {
    void load()
  }, [load])

  const agentName = (id: number | null) => {
    if (!id) return null
    return agents.find((a) => a.id === id)?.display_name ?? `Agent #${id}`
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!projectId || !title.trim()) return
    setSaving(true)
    try {
      const mins = Math.max(0, Number(inMinutes) || 0)
      await createCalendarEvent(Number(projectId), {
        title: title.trim(),
        note: note.trim(),
        trigger_kind: mins > 0 ? "after_time" : "at_time",
        in_minutes: mins,
        recurrence_kind: recurrence,
        ...(recurrence === "interval" ? { recurrence_interval_minutes: Math.max(1, Number(intervalMinutes) || 60) } : {}),
        ...(repeatUntilAck.trim() ? { repeat_until_ack_minutes: Math.max(1, Number(repeatUntilAck) || 1) } : {}),
        ...(targetAgentId ? { owner_kind: "agent", target_agent_id: Number(targetAgentId) } : { owner_kind: "user" }),
      })
      toast.success("Calendar event scheduled.")
      setTitle("")
      setNote("")
      setShowCreate(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't schedule event.")
    } finally {
      setSaving(false)
    }
  }

  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
      toast.success(label)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Action failed.")
    }
  }

  const dueCount = agenda?.due_now.length ?? 0
  const nextCount = agenda?.next_up.length ?? 0

  return (
    <V3Shell
      title="Calendar"
      actions={
        <>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCwIcon className="size-3.5" />
            Refresh
          </Button>
          <Button size="sm" onClick={() => setShowCreate((v) => !v)}>
            <PlusIcon className="size-3.5" />
            Schedule event
          </Button>
        </>
      }
    >
      <div className="grid w-full gap-5">
        {/* Summary row */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">Due now</p>
            <p className={cn("mt-1 text-2xl font-semibold tabular-nums", dueCount > 0 && "text-destructive")}>{dueCount}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">Next up</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{nextCount}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">Total shown</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{events.length}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs text-muted-foreground">Server clock</p>
            <p className="mt-1 truncate text-sm font-medium tabular-nums">{fmtTime(agenda?.server_time)}</p>
          </div>
        </div>

        {/* Create form */}
        {showCreate ? (
          <form onSubmit={(e) => void handleCreate(e)} className="grid w-full gap-4 rounded-xl border border-border bg-card p-5">
            <h2 className="text-sm font-semibold">New scheduled event / wake-me timer</h2>
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
              <div className="space-y-1.5 md:col-span-2">
                <Label htmlFor="cal-title">Title</Label>
                <Input id="cal-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Check VPS health & report back" required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cal-target">Target</Label>
                <select
                  id="cal-target"
                  value={targetAgentId}
                  onChange={(e) => setTargetAgentId(e.target.value)}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs"
                >
                  <option value="">Myself (human)</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      Agent: {a.display_name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cal-in">Fire in (minutes)</Label>
                <Input id="cal-in" type="number" min={0} value={inMinutes} onChange={(e) => setInMinutes(e.target.value)} />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="cal-rec">Recurrence</Label>
                <select
                  id="cal-rec"
                  value={recurrence}
                  onChange={(e) => setRecurrence(e.target.value as CalendarRecurrenceKind)}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs"
                >
                  <option value="none">One-time</option>
                  <option value="interval">Repeat every N minutes</option>
                  <option value="daily">Daily</option>
                </select>
              </div>
              {recurrence === "interval" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="cal-int">Interval (minutes)</Label>
                  <Input id="cal-int" type="number" min={1} value={intervalMinutes} onChange={(e) => setIntervalMinutes(e.target.value)} />
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="cal-repeat">Repeat-until-ack (min, optional)</Label>
                <Input id="cal-repeat" type="number" min={1} placeholder="e.g. 1" value={repeatUntilAck} onChange={(e) => setRepeatUntilAck(e.target.value)} />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="cal-note">Instructions / note</Label>
              <Textarea id="cal-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What should happen when this fires?" />
            </div>

            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" disabled={saving}>
                {saving ? <Spinner className="size-3.5" /> : null}
                Schedule
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowCreate(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2">
          {(["all", "agent", "user"] as const).map((k) => (
            <Button key={k} size="sm" variant={ownerFilter === k ? "default" : "outline"} onClick={() => setOwnerFilter(k)}>
              {k === "all" ? "All events" : k === "agent" ? "Agents" : "People"}
            </Button>
          ))}
          <Button size="sm" variant={showClosed ? "secondary" : "ghost"} onClick={() => setShowClosed((v) => !v)}>
            {showClosed ? "Showing closed" : "Show closed"}
          </Button>
        </div>

        {/* Event list */}
        {error ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">{error}</div>
        ) : loading ? (
          <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
            <Spinner className="size-4" /> Loading calendar…
          </div>
        ) : events.length === 0 ? (
          <StateView
            icon={CalendarClockIcon}
            title="No calendar events"
            description="Agents and humans can schedule wake-me timers, recurring checks, and cross-agent reminders here."
          />
        ) : (
          <div className="grid w-full gap-3">
            {events.map((ev) => {
              const isOpen = ev.status !== "acknowledged" && ev.status !== "cancelled"
              return (
                <article key={ev.id} className="rounded-xl border border-border bg-card p-4">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {ev.owner_kind === "agent" ? (
                          <BotIcon className="size-4 shrink-0 text-primary" />
                        ) : (
                          <UserIcon className="size-4 shrink-0 text-muted-foreground" />
                        )}
                        <h3 className="font-semibold">{ev.title}</h3>
                        <span className="text-xs text-muted-foreground tabular-nums">#{ev.id}</span>
                        {statusBadge(ev.status)}
                        {ev.recurrence_kind !== "none" ? (
                          <Badge variant="outline" className="gap-1 text-xs">
                            <RepeatIcon className="size-3" />
                            {ev.recurrence_kind}
                            {ev.recurrence_interval_minutes ? ` · ${ev.recurrence_interval_minutes}m` : ""}
                          </Badge>
                        ) : null}
                      </div>
                      {ev.note ? <p className="mt-1.5 text-sm text-muted-foreground whitespace-pre-wrap">{ev.note}</p> : null}
                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span>Scheduled: {fmtTime(ev.scheduled_at)} ({ev.timezone})</span>
                        {ev.owner_agent_id ? <span>Owner: {agentName(ev.owner_agent_id)}</span> : <span>Owner: User</span>}
                        <span>Source: {ev.source}</span>
                        {ev.delivery_count > 0 ? <span>Deliveries: {ev.delivery_count}</span> : null}
                      </div>
                      {ev.closing_note ? (
                        <div className="mt-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs">
                          <span className="font-medium text-emerald-700 dark:text-emerald-400">What was done: </span>
                          {ev.closing_note}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {isOpen && projectId ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
                      <Input
                        className="max-w-sm"
                        placeholder="Closing note (what was done)…"
                        value={closingNotes[ev.id] ?? ""}
                        onChange={(e) => setClosingNotes((p) => ({ ...p, [ev.id]: e.target.value }))}
                      />
                      <Button
                        size="sm"
                        onClick={() =>
                          void act("Event acknowledged.", async () => {
                            const res = await ackCalendarEvent(Number(projectId), ev.id, closingNotes[ev.id])
                            setClosingNotes((prev) => {
                              const next = { ...prev }
                              delete next[ev.id]
                              return next
                            })
                            return res
                          })
                        }
                      >
                        <CheckCircle2Icon className="size-3.5" />
                        Ack
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void act("Snoozed for 15 minutes.", () => snoozeCalendarEvent(Number(projectId), ev.id, 15))}
                      >
                        <ClockIcon className="size-3.5" />
                        Snooze 15m
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void act("Triggered now.", () => runNowCalendarEvent(Number(projectId), ev.id))}
                      >
                        <PlayIcon className="size-3.5" />
                        Run now
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        onClick={() => void act("Event cancelled.", () => cancelCalendarEvent(Number(projectId), ev.id))}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </V3Shell>
  )
}
