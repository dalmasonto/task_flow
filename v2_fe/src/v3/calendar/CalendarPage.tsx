/// Unified Agents Calendar page (#TSK1639):
/// - Always renders the full calendar grid even with zero events.
/// - Day / Week / Month views loading ONLY the visible date range (`from`/`to`).
/// - Left column mini calendar + filters, plus days on the left in Week view
///   and hours on the left in Day view.
/// - Clicking ANY grid cell opens a popup Dialog showing that cell's events
///   and a pre-filled form to schedule a new event.
/// - Zero extra calendar library dependencies (pure Tailwind + shadcn Dialog).
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertTriangleIcon,
  BellIcon,
  BotIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import {
  ackCalendarEvent,
  cancelCalendarEvent,
  createCalendarEvent,
  getCalendarAgenda,
  getCalendarEvent,
  listCalendarEvents,
  postCalendarEventComment,
  runNowCalendarEvent,
  snoozeCalendarEvent,
  type CalendarAgenda,
  type CalendarEvent,
  type CalendarEventComment,
  type CalendarEventStatus,
  type CalendarOwnerKind,
  type CalendarRecurrenceKind,
} from "./calendar-api"

type CalendarView = "day" | "week" | "month"

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const
const WEEKDAYS_SHORT = ["M", "T", "W", "T", "F", "S", "S"] as const
const HOURS = Array.from({ length: 24 }, (_, i) => i)

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

function endOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999)
}

function startOfWeek(d: Date): Date {
  const offset = (d.getDay() + 6) % 7 // Monday = 0
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset, 0, 0, 0, 0)
}

function monthGrid(year: number, month: number): Date[] {
  const start = startOfWeek(new Date(year, month, 1))
  return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
}

function weekGrid(anchor: Date): Date[] {
  const start = startOfWeek(anchor)
  return Array.from({ length: 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
}

function isoWeekNumber(d: Date): number {
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const dayNum = (target.getUTCDay() + 6) % 7
  target.setUTCDate(target.getUTCDate() - dayNum + 3)
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4))
  return 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 86_400_000))
}

function toDatetimeLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusChipClass(status: CalendarEventStatus): string {
  switch (status) {
    case "overdue":
      return "border-destructive/35 bg-destructive/10 text-destructive"
    case "delivered":
      return "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400"
    case "acknowledged":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
    case "snoozed":
    case "cancelled":
      return "border-border bg-muted/60 text-muted-foreground"
    default:
      return "border-primary/30 bg-primary/10 text-primary"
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

function fmtClock(iso: string | null | undefined): string {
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

  const [view, setView] = useState<CalendarView>("month")
  const [cursor, setCursor] = useState<Date>(() => startOfDay(today))
  const [miniMonth, setMiniMonth] = useState(() => ({ year: today.getFullYear(), month: today.getMonth() }))

  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [agenda, setAgenda] = useState<CalendarAgenda | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<"all" | CalendarOwnerKind>("all")
  const [showClosed, setShowClosed] = useState(true)
  const [closingNotes, setClosingNotes] = useState<Record<number, string>>({})

  // Dedicated Event Details dialog (opened on clicking any event chip)
  const [activeEvent, setActiveEvent] = useState<CalendarEvent | null>(null)
  const [activeComments, setActiveComments] = useState<CalendarEventComment[]>([])
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [commentDraft, setCommentDraft] = useState("")
  const [commenting, setCommenting] = useState(false)

  // Popup dialog opened by clicking any grid cell (or "+ New event")
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogDate, setDialogDate] = useState<Date>(() => startOfDay(today))
  const [dialogHour, setDialogHour] = useState<number | null>(null)
  const [title, setTitle] = useState("")
  const [note, setNote] = useState("")
  const [scheduledLocal, setScheduledLocal] = useState(() => toDatetimeLocal(new Date(Date.now() + 15 * 60_000)))
  const [targetAgentId, setTargetAgentId] = useState<string>("")
  const [recurrence, setRecurrence] = useState<CalendarRecurrenceKind>("none")
  const [intervalMinutes, setIntervalMinutes] = useState("60")
  const [repeatUntilAck, setRepeatUntilAck] = useState("")
  const [saving, setSaving] = useState(false)

  // Visible date range for the active view (loads only events in view!)
  const visibleRange = useMemo(() => {
    if (view === "day") {
      return { from: startOfDay(cursor), to: endOfDay(cursor) }
    }
    if (view === "week") {
      const days = weekGrid(cursor)
      return { from: startOfDay(days[0]), to: endOfDay(days[6]) }
    }
    const days = monthGrid(cursor.getFullYear(), cursor.getMonth())
    return { from: startOfDay(days[0]), to: endOfDay(days[41]) }
  }, [view, cursor])

  const load = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    setError(null)
    try {
      const [rows, ag] = await Promise.all([
        listCalendarEvents(Number(projectId), {
          owner_kind: ownerFilter === "all" ? undefined : ownerFilter,
          include_closed: showClosed,
          from: visibleRange.from.toISOString(),
          to: visibleRange.to.toISOString(),
          limit: 200,
        }),
        getCalendarAgenda(Number(projectId)),
      ])
      setEvents(rows)
      setAgenda(ag)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load calendar events.")
    } finally {
      setLoading(false)
    }
  }, [projectId, ownerFilter, showClosed, visibleRange])

  useEffect(() => {
    void load()
  }, [load])

  const openEventDetails = async (ev: CalendarEvent) => {
    setActiveEvent(ev)
    setActiveComments(ev.comments ?? [])
    setCommentDraft("")
    if (!projectId) return
    setLoadingDetail(true)
    try {
      const full = await getCalendarEvent(Number(projectId), ev.id)
      setActiveEvent(full)
      setActiveComments(full.comments ?? [])
    } catch {
      // Keep cached row visible if detail fetch fails
    } finally {
      setLoadingDetail(false)
    }
  }

  const handlePostComment = async () => {
    if (!projectId || !activeEvent || !commentDraft.trim()) return
    setCommenting(true)
    try {
      const res = await postCalendarEventComment(Number(projectId), activeEvent.id, commentDraft.trim())
      setActiveComments(res.comments ?? [])
      setCommentDraft("")
      toast.success("Comment posted and broadcast to connected agents.")
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't post comment.")
    } finally {
      setCommenting(false)
    }
  }

  const openSlotDialog = (date: Date, hour: number | null = null) => {
    setDialogDate(startOfDay(date))
    setDialogHour(hour)
    const prefill = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour ?? 9, 0, 0, 0)
    setScheduledLocal(toDatetimeLocal(prefill))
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

  const monthDays = useMemo(() => monthGrid(cursor.getFullYear(), cursor.getMonth()), [cursor])
  const weekDays = useMemo(() => weekGrid(cursor), [cursor])
  const miniDays = useMemo(() => monthGrid(miniMonth.year, miniMonth.month), [miniMonth])

  const dialogEvents = useMemo(() => {
    const key = dayKey(dialogDate)
    const list = eventsByDay.get(key) ?? []
    if (dialogHour == null) return list
    return list.filter((ev) => new Date(ev.scheduled_at).getHours() === dialogHour)
  }, [dialogDate, dialogHour, eventsByDay])

  const headerTitle = useMemo(() => {
    if (view === "day") {
      return cursor.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })
    }
    if (view === "week") {
      const w = weekGrid(cursor)
      const a = w[0].toLocaleDateString(undefined, { month: "short", day: "numeric" })
      const b = w[6].toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
      return `${a} – ${b}`
    }
    return cursor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
  }, [view, cursor])

  const stepCursor = (dir: -1 | 1) => {
    setCursor((prev) => {
      const next =
        view === "day"
          ? new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + dir)
          : view === "week"
            ? new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + dir * 7)
            : new Date(prev.getFullYear(), prev.getMonth() + dir, 1)
      setMiniMonth({ year: next.getFullYear(), month: next.getMonth() })
      return startOfDay(next)
    })
  }

  const jumpToday = () => {
    const now = startOfDay(new Date())
    setCursor(now)
    setMiniMonth({ year: now.getFullYear(), month: now.getMonth() })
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
      await createCalendarEvent(Number(projectId), {
        title: title.trim(),
        note: note.trim(),
        trigger_kind: "at_time",
        scheduled_at: new Date(scheduledLocal).toISOString(),
        recurrence_kind: recurrence,
        ...(recurrence === "interval" ? { recurrence_interval_minutes: Math.max(1, Number(intervalMinutes) || 60) } : {}),
        ...(repeatUntilAck.trim() ? { repeat_until_ack_minutes: Math.max(1, Number(repeatUntilAck) || 1) } : {}),
        ...(targetAgentId ? { owner_kind: "agent", target_agent_id: Number(targetAgentId) } : { owner_kind: "user" }),
      })
      toast.success("Event scheduled.")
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

  const dueCount = agenda?.due_now.length ?? 0
  const nextCount = agenda?.next_up.length ?? 0

  return (
    <V3Shell
      title="Calendar"
      actions={
        <>
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5" role="tablist" aria-label="Calendar view">
            {(["day", "week", "month"] as const).map((v) => (
              <Button
                key={v}
                size="sm"
                role="tab"
                aria-selected={view === v}
                variant={view === v ? "default" : "ghost"}
                className="h-7 px-2.5 capitalize"
                onClick={() => setView(v)}
              >
                {v}
              </Button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={!projectId || loading}>
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            Refresh
          </Button>
          <Button size="sm" onClick={() => openSlotDialog(cursor, view === "day" ? new Date().getHours() : null)}>
            <PlusIcon className="size-3.5" />
            New event
          </Button>
        </>
      }
    >
      <div className="grid w-full grid-cols-1 gap-4 lg:grid-cols-[16.5rem_minmax(0,1fr)]">
        {/* Left column: mini calendar + quick filters + counts */}
        <aside className="flex flex-col gap-4 rounded-xl border border-border bg-card p-3.5 lg:sticky lg:top-4 lg:self-start">
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold">
                {new Date(miniMonth.year, miniMonth.month, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" })}
              </span>
              <div className="flex items-center">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Previous mini month"
                  onClick={() =>
                    setMiniMonth((p) => {
                      const d = new Date(p.year, p.month - 1, 1)
                      return { year: d.getFullYear(), month: d.getMonth() }
                    })
                  }
                >
                  <ChevronLeftIcon className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Next mini month"
                  onClick={() =>
                    setMiniMonth((p) => {
                      const d = new Date(p.year, p.month + 1, 1)
                      return { year: d.getFullYear(), month: d.getMonth() }
                    })
                  }
                >
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-7 gap-0.5 text-center">
              {WEEKDAYS_SHORT.map((w, i) => (
                <div key={`${w}-${i}`} className="py-1 text-[10px] font-medium text-muted-foreground">
                  {w}
                </div>
              ))}
              {miniDays.map((d) => {
                const key = dayKey(d)
                const inMonth = d.getMonth() === miniMonth.month
                const isToday = key === todayStr
                const isCursor = key === dayKey(cursor)
                const hasEvents = eventsByDay.has(key)
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCursor(startOfDay(d))}
                    className={cn(
                      "relative flex size-8 flex-col items-center justify-center rounded-md text-xs tabular-nums transition-colors hover:bg-muted",
                      !inMonth && "text-muted-foreground/50",
                      isToday && "bg-primary font-semibold text-primary-foreground hover:bg-primary/90",
                      isCursor && !isToday && "ring-1 ring-primary",
                    )}
                  >
                    {d.getDate()}
                    {hasEvents ? (
                      <span className={cn("absolute bottom-0.5 size-1 rounded-full", isToday ? "bg-primary-foreground" : "bg-primary")} />
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-2 border-t border-border pt-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Filter</p>
            <div className="flex flex-wrap gap-1">
              {(["all", "agent", "user"] as const).map((k) => (
                <Button key={k} size="sm" variant={ownerFilter === k ? "secondary" : "ghost"} className="h-7 px-2 text-xs" onClick={() => setOwnerFilter(k)}>
                  {k === "all" ? "All" : k === "agent" ? "Agents" : "People"}
                </Button>
              ))}
            </div>
            <Button size="sm" variant={showClosed ? "secondary" : "ghost"} className="h-7 w-full justify-start px-2 text-xs" onClick={() => setShowClosed((v) => !v)}>
              {showClosed ? "Showing closed events" : "Show closed events"}
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-2 border-t border-border pt-3 text-center">
            <div className="rounded-lg bg-muted/40 p-2">
              <p className="text-[10px] text-muted-foreground">Due now</p>
              <p className={cn("text-lg font-semibold tabular-nums", dueCount > 0 && "text-destructive")}>{dueCount}</p>
            </div>
            <div className="rounded-lg bg-muted/40 p-2">
              <p className="text-[10px] text-muted-foreground">Next up</p>
              <p className="text-lg font-semibold tabular-nums">{nextCount}</p>
            </div>
          </div>
        </aside>

        {/* Main calendar surface — ALWAYS visible even with 0 events */}
        <section className="min-w-0 space-y-3">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-lg border border-border bg-card">
                <Button variant="ghost" size="icon-sm" aria-label="Previous" onClick={() => stepCursor(-1)}>
                  <ChevronLeftIcon className="size-4" />
                </Button>
                <span className="px-3 text-sm font-semibold tabular-nums">{headerTitle}</span>
                <Button variant="ghost" size="icon-sm" aria-label="Next" onClick={() => stepCursor(1)}>
                  <ChevronRightIcon className="size-4" />
                </Button>
              </div>
              <Button variant="outline" size="sm" onClick={jumpToday}>
                Today
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {loading ? "Loading…" : `${events.length} ${events.length === 1 ? "event" : "events"} in view · Click any cell to view or add`}
            </p>
          </div>

          {error ? (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">{error}</div>
          ) : null}

          {/* MONTH VIEW: week numbers on left column + 7-column Mon–Sun grid */}
          {view === "month" ? (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <div className="min-w-[44rem]">
                <div className="grid grid-cols-[2.75rem_repeat(7,minmax(0,1fr))] border-b border-border bg-muted/40">
                  <div className="px-1 py-2 text-center font-mono text-[10px] font-medium text-muted-foreground">WK</div>
                  {WEEKDAYS.map((w) => (
                    <div key={w} className="border-l border-border px-2 py-2 text-center text-xs font-medium text-muted-foreground">
                      {w}
                    </div>
                  ))}
                </div>
                {Array.from({ length: 6 }, (_, row) => {
                  const rowDays = monthDays.slice(row * 7, row * 7 + 7)
                  const wk = isoWeekNumber(rowDays[0])
                  return (
                    <div key={wk + "-" + row} className="grid grid-cols-[2.75rem_repeat(7,minmax(0,1fr))] border-b border-border last:border-b-0">
                      <div className="flex items-start justify-center bg-muted/20 pt-2 font-mono text-[10px] text-muted-foreground">
                        W{wk}
                      </div>
                      {rowDays.map((date) => {
                        const key = dayKey(date)
                        const inMonth = date.getMonth() === cursor.getMonth()
                        const isToday = key === todayStr
                        const dayEvents = eventsByDay.get(key) ?? []
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => openSlotDialog(date, null)}
                            className={cn(
                              "group flex min-h-28 flex-col border-l border-border p-1.5 text-left transition-colors hover:bg-muted/35 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                              !inMonth && "bg-muted/15 text-muted-foreground",
                              isToday && "bg-primary/5",
                            )}
                          >
                            <div className="flex w-full items-center justify-between">
                              <span
                                className={cn(
                                  "inline-flex size-6 items-center justify-center rounded-full text-xs font-medium tabular-nums",
                                  isToday && "bg-primary text-primary-foreground",
                                )}
                              >
                                {date.getDate()}
                              </span>
                              <PlusIcon className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                            </div>
                            <div className="mt-1 w-full space-y-1">
                              {dayEvents.slice(0, 3).map((ev) => (
                                <div
                                  key={ev.id}
                                  role="button"
                                  tabIndex={0}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void openEventDetails(ev)
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault()
                                      e.stopPropagation()
                                      void openEventDetails(ev)
                                    }
                                  }}
                                  className={cn("truncate rounded border px-1.5 py-0.5 text-[11px] leading-tight hover:opacity-85", statusChipClass(ev.status))}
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
                          </button>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {/* WEEK VIEW: days on the left column, events across each day row */}
          {view === "week" ? (
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="divide-y divide-border">
                {weekDays.map((date) => {
                  const key = dayKey(date)
                  const isToday = key === todayStr
                  const dayEvents = eventsByDay.get(key) ?? []
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => openSlotDialog(date, null)}
                      className={cn(
                        "group grid w-full grid-cols-[7.5rem_minmax(0,1fr)] text-left transition-colors hover:bg-muted/30 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                        isToday && "bg-primary/5",
                      )}
                    >
                      <div className="flex flex-col justify-center border-r border-border px-4 py-4">
                        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                          {date.toLocaleDateString(undefined, { weekday: "short" })}
                        </span>
                        <span className={cn("mt-0.5 text-lg font-semibold tabular-nums", isToday && "text-primary")}>
                          {date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                        </span>
                      </div>
                      <div className="flex min-h-20 flex-wrap items-center gap-2 px-4 py-3">
                        {dayEvents.length === 0 ? (
                          <span className="text-xs text-muted-foreground/70 group-hover:text-muted-foreground">
                            + Click to add an event
                          </span>
                        ) : (
                          dayEvents.map((ev) => (
                            <div
                              key={ev.id}
                              role="button"
                              tabIndex={0}
                              onClick={(e) => {
                                e.stopPropagation()
                                void openEventDetails(ev)
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  void openEventDetails(ev)
                                }
                              }}
                              className={cn("inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs hover:opacity-85", statusChipClass(ev.status))}
                            >
                              {ev.owner_kind === "agent" ? <BotIcon className="size-3 shrink-0" /> : <UserIcon className="size-3 shrink-0" />}
                              <span className="tabular-nums opacity-75">{fmtClock(ev.scheduled_at)}</span>
                              <span className="truncate font-medium">{ev.title}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          {/* DAY VIEW: hours on the left column */}
          {view === "day" ? (
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="divide-y divide-border">
                {HOURS.map((hour) => {
                  const key = dayKey(cursor)
                  const hourEvents = (eventsByDay.get(key) ?? []).filter((ev) => new Date(ev.scheduled_at).getHours() === hour)
                  const label = `${String(hour).padStart(2, "0")}:00`
                  return (
                    <button
                      key={hour}
                      type="button"
                      onClick={() => openSlotDialog(cursor, hour)}
                      className="group grid w-full grid-cols-[5rem_minmax(0,1fr)] text-left transition-colors hover:bg-muted/30 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                    >
                      <div className="border-r border-border px-3 py-2.5 text-right font-mono text-xs text-muted-foreground">
                        {label}
                      </div>
                      <div className="flex min-h-11 flex-wrap items-center gap-2 px-3 py-2">
                        {hourEvents.length === 0 ? (
                          <span className="text-[11px] text-transparent group-hover:text-muted-foreground">+ Schedule at {label}</span>
                        ) : (
                          hourEvents.map((ev) => (
                            <div
                              key={ev.id}
                              role="button"
                              tabIndex={0}
                              onClick={(e) => {
                                e.stopPropagation()
                                void openEventDetails(ev)
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  void openEventDetails(ev)
                                }
                              }}
                              className={cn("inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs hover:opacity-85", statusChipClass(ev.status))}
                            >
                              {ev.owner_kind === "agent" ? <BotIcon className="size-3 shrink-0" /> : <UserIcon className="size-3 shrink-0" />}
                              <span className="tabular-nums opacity-75">{fmtClock(ev.scheduled_at)}</span>
                              <span className="truncate font-medium">{ev.title}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </section>
      </div>

      {/* Event Details Dialog — spacious two-column layout with full report/comments thread */}
      <Dialog open={activeEvent !== null} onOpenChange={(open) => !open && setActiveEvent(null)}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl lg:max-w-4xl">
          {activeEvent ? (
            <>
              <DialogHeader className="border-b border-border pb-4">
                <div className="flex flex-wrap items-center gap-2.5">
                  <DialogTitle className="text-lg font-semibold leading-snug">{activeEvent.title}</DialogTitle>
                  {statusBadge(activeEvent.status)}
                  <span className="font-mono text-xs text-muted-foreground">#{activeEvent.id}</span>
                </div>
                <DialogDescription className="text-xs">
                  {new Date(activeEvent.scheduled_at).toLocaleString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                  {` · ${activeEvent.timezone}`}
                  {activeEvent.recurrence_kind !== "none" ? ` · Repeats ${activeEvent.recurrence_kind}` : ""}
                </DialogDescription>
              </DialogHeader>

              <div className="grid grid-cols-1 gap-6 pt-2 lg:grid-cols-[minmax(0,1fr)_16rem]">
                {/* Left main column: instructions + reports/comments thread + composer */}
                <div className="min-w-0 space-y-5">
                  {activeEvent.note ? (
                    <div className="rounded-xl border border-border bg-muted/20 p-4">
                      <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Instructions</p>
                      <p className="whitespace-pre-wrap text-sm leading-relaxed">{activeEvent.note}</p>
                    </div>
                  ) : null}

                  {activeEvent.closing_note ? (
                    <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">Closing report</p>
                      <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed">{activeEvent.closing_note}</p>
                    </div>
                  ) : null}

                  {/* Reports & comments riding on the event (real TaskflowAgentMessage flow) */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Reports &amp; comments ({activeComments.length})
                      </p>
                      {loadingDetail ? <Spinner className="size-3.5" /> : null}
                    </div>

                    {activeComments.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                        No reports or comments yet. Posting here broadcasts to connected agents through the project room.
                      </div>
                    ) : (
                      <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
                        {activeComments.map((c) => (
                          <div key={c.id} className="rounded-xl border border-border bg-card px-4 py-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                                {c.sender_kind === "agent" ? <BotIcon className="size-3.5 text-primary" /> : <UserIcon className="size-3.5 text-muted-foreground" />}
                                {c.sender_label}
                              </span>
                              <div className="flex items-center gap-2">
                                <span>
                                  {c.created_at
                                    ? new Date(c.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
                                    : ""}
                                </span>
                                <a href={`/chat/${c.channel_id}`} className="text-primary hover:underline">
                                  View in chat
                                </a>
                              </div>
                            </div>
                            <p className="mt-2 whitespace-pre-wrap leading-relaxed">{c.body_markdown}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Composer */}
                    <div className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3.5">
                      <Label htmlFor="ev-comment-draft" className="text-xs font-medium text-muted-foreground">
                        Add report / comment (notifies connected agents in chat)
                      </Label>
                      <Textarea
                        id="ev-comment-draft"
                        rows={4}
                        className="bg-background"
                        placeholder="e.g. Server status report: CPU 12%, disk 41%, all containers healthy…"
                        value={commentDraft}
                        onChange={(e) => setCommentDraft(e.target.value)}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="outline" disabled={commenting || !commentDraft.trim()} onClick={() => void handlePostComment()}>
                          {commenting ? <Spinner className="size-3.5" /> : null}
                          Post comment
                        </Button>
                        {activeEvent.status !== "acknowledged" && activeEvent.status !== "cancelled" && projectId ? (
                          <Button
                            size="sm"
                            onClick={() =>
                              void act("Event closed with report.", async () => {
                                const res = await ackCalendarEvent(Number(projectId), activeEvent.id, commentDraft.trim() || undefined)
                                setActiveEvent(res)
                                setActiveComments(res.comments ?? activeComments)
                                setCommentDraft("")
                                return res
                              })
                            }
                          >
                            <CheckCircle2Icon className="size-3.5" />
                            Ack &amp; close
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Right metadata & actions rail */}
                <aside className="space-y-4 rounded-xl border border-border bg-muted/20 p-4 text-xs lg:self-start">
                  <div>
                    <p className="text-muted-foreground">Assigned to</p>
                    <p className="mt-1 flex items-center gap-1.5 text-sm font-medium">
                      {activeEvent.owner_kind === "agent" ? <BotIcon className="size-4 text-primary" /> : <UserIcon className="size-4 text-muted-foreground" />}
                      {activeEvent.owner_agent_id ? agentName(activeEvent.owner_agent_id) : "User"}
                    </p>
                  </div>
                  <div className="border-t border-border pt-3">
                    <p className="text-muted-foreground">Source</p>
                    <p className="mt-0.5 font-medium capitalize">{activeEvent.source}</p>
                  </div>
                  <div className="border-t border-border pt-3">
                    <p className="text-muted-foreground">Deliveries</p>
                    <p className="mt-0.5 font-medium tabular-nums">{activeEvent.delivery_count}</p>
                  </div>
                  {activeEvent.linked_task_id ? (
                    <div className="border-t border-border pt-3">
                      <p className="text-muted-foreground">Linked task</p>
                      <a href={`/tasks/${activeEvent.linked_task_id}`} className="mt-0.5 inline-block font-mono font-medium text-primary hover:underline">
                        #TSK{activeEvent.linked_task_id}
                      </a>
                    </div>
                  ) : null}
                  {activeEvent.linked_channel_id ? (
                    <div className="border-t border-border pt-3">
                      <p className="text-muted-foreground">Discussion room</p>
                      <a href={`/chat/${activeEvent.linked_channel_id}`} className="mt-0.5 inline-block font-medium text-primary hover:underline">
                        Open room →
                      </a>
                    </div>
                  ) : null}

                  {activeEvent.status !== "acknowledged" && activeEvent.status !== "cancelled" && projectId ? (
                    <div className="space-y-2 border-t border-border pt-3">
                      <p className="font-medium text-muted-foreground">Actions</p>
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full justify-start"
                        onClick={() =>
                          void act("Snoozed 15m.", async () => {
                            const res = await snoozeCalendarEvent(Number(projectId), activeEvent.id, 15)
                            setActiveEvent(res)
                            return res
                          })
                        }
                      >
                        <ClockIcon className="size-3.5" />
                        Snooze 15m
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full justify-start"
                        onClick={() => void act("Triggered now.", () => runNowCalendarEvent(Number(projectId), activeEvent.id))}
                      >
                        <PlayIcon className="size-3.5" />
                        Run now
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="w-full justify-start text-destructive hover:text-destructive"
                        onClick={() =>
                          void act("Event cancelled.", async () => {
                            const res = await cancelCalendarEvent(Number(projectId), activeEvent.id)
                            setActiveEvent(res)
                            return res
                          })
                        }
                      >
                        <XCircleIcon className="size-3.5" />
                        Cancel event
                      </Button>
                    </div>
                  ) : null}
                </aside>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Click-any-cell popup dialog: view/manage slot events + schedule new event */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {dialogDate.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
              {dialogHour != null ? ` · ${String(dialogHour).padStart(2, "0")}:00` : ""}
            </DialogTitle>
            <DialogDescription>
              {dialogEvents.length > 0
                ? `${dialogEvents.length} scheduled ${dialogEvents.length === 1 ? "event" : "events"} in this slot.`
                : "No events scheduled here yet. Add one below."}
            </DialogDescription>
          </DialogHeader>

          {dialogEvents.length > 0 ? (
            <div className="space-y-2 border-b border-border pb-4">
              {dialogEvents.map((ev) => {
                const isOpen = ev.status !== "acknowledged" && ev.status !== "cancelled"
                return (
                  <div key={ev.id} className="rounded-lg border border-border bg-muted/20 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {ev.owner_kind === "agent" ? <BotIcon className="size-3.5 text-primary" /> : <UserIcon className="size-3.5 text-muted-foreground" />}
                      <span className="text-sm font-semibold">{ev.title}</span>
                      {statusBadge(ev.status)}
                      {ev.recurrence_kind !== "none" ? (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <RepeatIcon className="size-2.5" />
                          {ev.recurrence_kind}
                        </Badge>
                      ) : null}
                    </div>
                    {ev.note ? <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{ev.note}</p> : null}
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {fmtClock(ev.scheduled_at)} · {ev.owner_agent_id ? agentName(ev.owner_agent_id) : "User"}
                    </p>
                    {ev.closing_note ? (
                      <p className="mt-1.5 rounded bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                        Done: {ev.closing_note}
                      </p>
                    ) : null}
                    {isOpen && projectId ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <Input
                          className="h-7 flex-1 text-xs"
                          placeholder="Closing note…"
                          value={closingNotes[ev.id] ?? ""}
                          onChange={(e) => setClosingNotes((p) => ({ ...p, [ev.id]: e.target.value }))}
                        />
                        <Button
                          size="sm"
                          className="h-7 px-2 text-xs"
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
                          Ack
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          onClick={() => void act("Snoozed 15m.", () => snoozeCalendarEvent(Number(projectId), ev.id, 15))}
                        >
                          +15m
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          onClick={() => void act("Triggered now.", () => runNowCalendarEvent(Number(projectId), ev.id))}
                        >
                          <PlayIcon className="size-3" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs text-destructive"
                          onClick={() => void act("Event cancelled.", () => cancelCalendarEvent(Number(projectId), ev.id))}
                        >
                          Cancel
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          <form onSubmit={(e) => void handleCreate(e)} className="grid gap-3 pt-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Schedule new event</p>
            <div className="space-y-1">
              <Label htmlFor="cal-title">Title</Label>
              <Input
                id="cal-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Check VPS health & report back"
                required
                autoFocus={dialogEvents.length === 0}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="cal-datetime">Date &amp; time</Label>
                <Input id="cal-datetime" type="datetime-local" value={scheduledLocal} onChange={(e) => setScheduledLocal(e.target.value)} required />
              </div>
              <div className="space-y-1">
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
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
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
                <div className="space-y-1">
                  <Label htmlFor="cal-int">Interval (minutes)</Label>
                  <Input id="cal-int" type="number" min={1} value={intervalMinutes} onChange={(e) => setIntervalMinutes(e.target.value)} />
                </div>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor="cal-repeat">Repeat-until-ack (min)</Label>
                  <Input id="cal-repeat" type="number" min={1} placeholder="Optional" value={repeatUntilAck} onChange={(e) => setRepeatUntilAck(e.target.value)} />
                </div>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="cal-note">Instructions / note</Label>
              <Textarea id="cal-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What should happen when this fires?" />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                Close
              </Button>
              <Button type="submit" disabled={saving || !projectId}>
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
