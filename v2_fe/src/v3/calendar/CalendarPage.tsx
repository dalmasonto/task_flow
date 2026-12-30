/// Unified Agents Calendar page (#TSK1639): full-width month calendar grid +
/// selected-day inspector rail, optional list view toggle, and a dialog for
/// creating new scheduled events / wake-me timers.
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangleIcon,
  BellIcon,
  BotIcon,
  CalendarClockIcon,
  CalendarDaysIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  ListIcon,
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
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

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const

function dayKey(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function toDatetimeLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1)
  // Convert Sunday=0..Saturday=6 into Monday=0..Sunday=6
  const startOffset = (first.getDay() + 6) % 7
  const start = new Date(year, month, 1 - startOffset)
  return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
}

function statusChipClass(status: CalendarEventStatus): string {
  switch (status) {
    case "overdue":
      return "border-destructive/30 bg-destructive/10 text-destructive"
    case "delivered":
      return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400"
    case "acknowledged":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
    case "snoozed":
    case "cancelled":
      return "border-border bg-muted/60 text-muted-foreground"
    default:
      return "border-primary/25 bg-primary/10 text-primary"
  }
}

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

function fmtClock(iso: string | null | undefined) {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

export function CalendarPage() {
  const { live, activeProject } = useWorkspace()
  const projectId = live?.project.id ?? activeProject?.id ?? null
  const agents = live?.agents ?? []

  const today = useMemo(() => new Date(), [])
  const todayStr = dayKey(today)

  const [view, setView] = useState<"month" | "list">("month")
  const [cursorMonth, setCursorMonth] = useState(() => ({ year: today.getFullYear(), month: today.getMonth() }))
  const [selectedDay, setSelectedDay] = useState<string>(todayStr)

  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [agenda, setAgenda] = useState<CalendarAgenda | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<"all" | CalendarOwnerKind>("all")
  const [showClosed, setShowClosed] = useState(false)
  const [closingNotes, setClosingNotes] = useState<Record<number, string>>({})

  // New event dialog state
  const [dialogOpen, setDialogOpen] = useState(false)
  const [title, setTitle] = useState("")
  const [note, setNote] = useState("")
  const [whenMode, setWhenMode] = useState<"datetime" | "relative">("datetime")
  const [scheduledLocal, setScheduledLocal] = useState(() => toDatetimeLocal(new Date(Date.now() + 15 * 60_000)))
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
          limit: 200,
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

  const openCreateDialog = (date?: Date) => {
    const base = date ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 9, 0, 0, 0) : new Date(Date.now() + 15 * 60_000)
    setScheduledLocal(toDatetimeLocal(base))
    setWhenMode(date ? "datetime" : "relative")
    setDialogOpen(true)
  }

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>()
    for (const ev of events) {
      const d = new Date(ev.scheduled_at)
      if (Number.isNaN(d.getTime())) continue
      const key = dayKey(d)
      const list = map.get(key)
      if (list) list.push(ev)
      else map.set(key, [ev])
    }
    for (const list of map.values()) {
      list.sort((a, b) => new Date(a.scheduled_at).getTime() - new Date(b.scheduled_at).getTime())
    }
    return map
  }, [events])

  const days = useMemo(() => monthGrid(cursorMonth.year, cursorMonth.month), [cursorMonth])
  const monthLabel = useMemo(
    () => new Date(cursorMonth.year, cursorMonth.month, 1).toLocaleString(undefined, { month: "long", year: "numeric" }),
    [cursorMonth],
  )
  const selectedDayEvents = eventsByDay.get(selectedDay) ?? []
  const selectedDateObj = useMemo(() => {
    const [y, m, d] = selectedDay.split("-").map(Number)
    return new Date(y, (m || 1) - 1, d || 1)
  }, [selectedDay])

  const shiftMonth = (delta: number) => {
    setCursorMonth((prev) => {
      const d = new Date(prev.year, prev.month + delta, 1)
      return { year: d.getFullYear(), month: d.getMonth() }
    })
  }

  const jumpToday = () => {
    const now = new Date()
    setCursorMonth({ year: now.getFullYear(), month: now.getMonth() })
    setSelectedDay(dayKey(now))
  }

  const agentName = (id: number | null) => {
    if (!id) return null
    return agents.find((a) => a.id === id)?.display_name ?? `Agent #${id}`
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!projectId || !title.trim()) return
    setSaving(true)
    try {
      const payload =
        whenMode === "datetime" && scheduledLocal
          ? {
              trigger_kind: "at_time" as const,
              scheduled_at: new Date(scheduledLocal).toISOString(),
            }
          : {
              trigger_kind: (Math.max(0, Number(inMinutes) || 0) > 0 ? "after_time" : "at_time") as "after_time" | "at_time",
              in_minutes: Math.max(0, Number(inMinutes) || 0),
            }

      await createCalendarEvent(Number(projectId), {
        title: title.trim(),
        note: note.trim(),
        ...payload,
        recurrence_kind: recurrence,
        ...(recurrence === "interval" ? { recurrence_interval_minutes: Math.max(1, Number(intervalMinutes) || 60) } : {}),
        ...(repeatUntilAck.trim() ? { repeat_until_ack_minutes: Math.max(1, Number(repeatUntilAck) || 1) } : {}),
        ...(targetAgentId ? { owner_kind: "agent", target_agent_id: Number(targetAgentId) } : { owner_kind: "user" }),
      })
      toast.success("Calendar event scheduled.")
      setTitle("")
      setNote("")
      setRecurrence("none")
      setRepeatUntilAck("")
      setDialogOpen(false)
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

  const renderEventCard = (ev: CalendarEvent, compact = false) => {
    const isOpen = ev.status !== "acknowledged" && ev.status !== "cancelled"
    return (
      <article key={ev.id} className={cn("rounded-xl border border-border bg-card", compact ? "p-3" : "p-4")}>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {ev.owner_kind === "agent" ? (
                <BotIcon className="size-3.5 shrink-0 text-primary" />
              ) : (
                <UserIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <h3 className={cn("font-semibold", compact ? "text-sm" : "text-base")}>{ev.title}</h3>
              {!compact ? <span className="text-xs text-muted-foreground tabular-nums">#{ev.id}</span> : null}
              {statusBadge(ev.status)}
              {ev.recurrence_kind !== "none" ? (
                <Badge variant="outline" className="gap-1 text-xs">
                  <RepeatIcon className="size-3" />
                  {ev.recurrence_kind}
                  {ev.recurrence_interval_minutes ? ` · ${ev.recurrence_interval_minutes}m` : ""}
                </Badge>
              ) : null}
            </div>
            {ev.note ? <p className="mt-1.5 whitespace-pre-wrap text-xs text-muted-foreground">{ev.note}</p> : null}
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{compact ? fmtClock(ev.scheduled_at) : `${fmtTime(ev.scheduled_at)} (${ev.timezone})`}</span>
              <span>{ev.owner_agent_id ? agentName(ev.owner_agent_id) : "User"}</span>
              {!compact ? <span>Source: {ev.source}</span> : null}
            </div>
            {ev.closing_note ? (
              <div className="mt-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-2.5 py-1.5 text-xs">
                <span className="font-medium text-emerald-700 dark:text-emerald-400">Done: </span>
                {ev.closing_note}
              </div>
            ) : null}
          </div>
        </div>

        {isOpen && projectId ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5">
            <Input
              className={cn("h-8 text-xs", compact ? "w-full" : "max-w-sm")}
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
              +15m
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void act("Triggered now.", () => runNowCalendarEvent(Number(projectId), ev.id))}
            >
              <PlayIcon className="size-3.5" />
              Run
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
  }

  const dueCount = agenda?.due_now.length ?? 0
  const nextCount = agenda?.next_up.length ?? 0

  return (
    <V3Shell
      title="Calendar"
      actions={
        <>
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
            <Button size="sm" variant={view === "month" ? "default" : "ghost"} className="h-7 px-2.5" onClick={() => setView("month")}>
              <CalendarDaysIcon className="size-3.5" />
              Month
            </Button>
            <Button size="sm" variant={view === "list" ? "default" : "ghost"} className="h-7 px-2.5" onClick={() => setView("list")}>
              <ListIcon className="size-3.5" />
              List
            </Button>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            Refresh
          </Button>
          <Button size="sm" onClick={() => openCreateDialog()}>
            <PlusIcon className="size-3.5" />
            New event
          </Button>
        </>
      }
    >
      <div className="grid w-full gap-4">
        {/* Toolbar: month nav + filters + compact stats */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {view === "month" ? (
              <>
                <div className="inline-flex items-center rounded-lg border border-border bg-card">
                  <Button variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => shiftMonth(-1)}>
                    <ChevronLeftIcon className="size-4" />
                  </Button>
                  <button type="button" onClick={jumpToday} className="px-2.5 text-sm font-semibold tabular-nums hover:text-primary">
                    {monthLabel}
                  </button>
                  <Button variant="ghost" size="icon-sm" aria-label="Next month" onClick={() => shiftMonth(1)}>
                    <ChevronRightIcon className="size-4" />
                  </Button>
                </div>
                <Button variant="outline" size="sm" onClick={jumpToday}>
                  Today
                </Button>
              </>
            ) : null}
            <div className="flex flex-wrap items-center gap-1">
              {(["all", "agent", "user"] as const).map((k) => (
                <Button key={k} size="sm" variant={ownerFilter === k ? "secondary" : "ghost"} onClick={() => setOwnerFilter(k)}>
                  {k === "all" ? "All" : k === "agent" ? "Agents" : "People"}
                </Button>
              ))}
              <Button size="sm" variant={showClosed ? "secondary" : "ghost"} onClick={() => setShowClosed((v) => !v)}>
                {showClosed ? "Closed: shown" : "Show closed"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className={cn("font-medium", dueCount > 0 && "text-destructive")}>Due now: {dueCount}</span>
            <span>Next up: {nextCount}</span>
            <span>Server: {fmtTime(agenda?.server_time)}</span>
          </div>
        </div>

        {error ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">{error}</div>
        ) : null}

        {view === "month" ? (
          <div className="grid w-full grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
            {/* Real 7-column month calendar */}
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="grid grid-cols-7 border-b border-border bg-muted/40">
                {WEEKDAYS.map((day) => (
                  <div key={day} className="px-2 py-2 text-center text-xs font-medium text-muted-foreground">
                    {day}
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-7 divide-x divide-y divide-border">
                {days.map((date) => {
                  const key = dayKey(date)
                  const inMonth = date.getMonth() === cursorMonth.month
                  const isToday = key === todayStr
                  const isSelected = key === selectedDay
                  const dayEvents = eventsByDay.get(key) ?? []

                  return (
                    <div
                      key={key}
                      onClick={() => setSelectedDay(key)}
                      className={cn(
                        "group flex min-h-24 cursor-pointer flex-col p-1.5 transition-colors hover:bg-muted/30 sm:min-h-28",
                        !inMonth && "bg-muted/20 text-muted-foreground",
                        isSelected && "bg-primary/5 ring-1 ring-inset ring-primary/40",
                      )}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={cn(
                            "inline-flex size-6 items-center justify-center rounded-full text-xs font-medium tabular-nums",
                            isToday && "bg-primary text-primary-foreground",
                          )}
                        >
                          {date.getDate()}
                        </span>
                        <button
                          type="button"
                          aria-label={`Add event on ${key}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedDay(key)
                            openCreateDialog(date)
                          }}
                          className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
                        >
                          <PlusIcon className="size-3.5" />
                        </button>
                      </div>

                      <div className="mt-1 space-y-1">
                        {dayEvents.slice(0, 3).map((ev) => (
                          <div
                            key={ev.id}
                            className={cn("truncate rounded border px-1.5 py-0.5 text-[11px] leading-tight", statusChipClass(ev.status))}
                            title={`${fmtClock(ev.scheduled_at)} ${ev.title}`}
                          >
                            <span className="mr-1 tabular-nums opacity-75">{fmtClock(ev.scheduled_at)}</span>
                            <span className="font-medium">{ev.title}</span>
                          </div>
                        ))}
                        {dayEvents.length > 3 ? (
                          <div className="px-1 text-[10px] font-medium text-muted-foreground">+{dayEvents.length - 3} more</div>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Selected day side panel */}
            <aside className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:sticky lg:top-4 lg:self-start">
              <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
                <div>
                  <h2 className="text-sm font-semibold">
                    {selectedDateObj.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    {selectedDayEvents.length} {selectedDayEvents.length === 1 ? "event" : "events"}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => openCreateDialog(selectedDateObj)}>
                  <PlusIcon className="size-3.5" />
                  Add
                </Button>
              </div>

              {loading && events.length === 0 ? (
                <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" /> Loading events…
                </div>
              ) : selectedDayEvents.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
                  No events on this day. Click Add to schedule one.
                </p>
              ) : (
                <div className="space-y-2.5">{selectedDayEvents.map((ev) => renderEventCard(ev, true))}</div>
              )}
            </aside>
          </div>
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
          <div className="grid w-full gap-3">{events.map((ev) => renderEventCard(ev))}</div>
        )}
      </div>

      {/* Create Event Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New calendar event</DialogTitle>
            <DialogDescription>Schedule a wake-me timer, recurring check, or reminder for yourself or an agent.</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreate(e)} className="grid gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="cal-title">Title</Label>
              <Input
                id="cal-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Check VPS health & report back"
                required
                autoFocus
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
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
                <Label htmlFor="cal-when-mode">Schedule by</Label>
                <select
                  id="cal-when-mode"
                  value={whenMode}
                  onChange={(e) => setWhenMode(e.target.value as "datetime" | "relative")}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs"
                >
                  <option value="datetime">Date &amp; time</option>
                  <option value="relative">In N minutes</option>
                </select>
              </div>
            </div>

            {whenMode === "datetime" ? (
              <div className="space-y-1.5">
                <Label htmlFor="cal-datetime">Date &amp; time</Label>
                <Input id="cal-datetime" type="datetime-local" value={scheduledLocal} onChange={(e) => setScheduledLocal(e.target.value)} required />
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor="cal-in">Fire in (minutes)</Label>
                <Input id="cal-in" type="number" min={0} value={inMinutes} onChange={(e) => setInMinutes(e.target.value)} />
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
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
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="cal-repeat">Repeat-until-ack (min)</Label>
                  <Input id="cal-repeat" type="number" min={1} placeholder="Optional" value={repeatUntilAck} onChange={(e) => setRepeatUntilAck(e.target.value)} />
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="cal-note">Instructions / note</Label>
              <Textarea id="cal-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What should happen when this fires?" />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? <Spinner className="size-3.5" /> : null}
                Schedule event
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </V3Shell>
  )
}
