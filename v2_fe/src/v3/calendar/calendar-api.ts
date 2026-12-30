/// Unified Agents Calendar API client (#TSK1639).
/// Mirrors backend/plugins/taskflow-toolbox/src/calendar.rs.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type CalendarOwnerKind = "agent" | "user"
export type CalendarTriggerKind =
  | "at_time"
  | "after_time"
  | "task_unblocked"
  | "reply_to_message"
  | "message_in_room"
export type CalendarRecurrenceKind = "none" | "interval" | "daily" | "cron"
export type CalendarEventStatus =
  | "scheduled"
  | "delivered"
  | "acknowledged"
  | "snoozed"
  | "overdue"
  | "cancelled"

export type CalendarEventComment = {
  id: number
  channel_id: number
  sender_kind: "user" | "agent" | string
  sender_label: string
  body_markdown: string
  created_at: string | null
}

export type CalendarEvent = {
  id: number
  project_id: number
  owner_kind: CalendarOwnerKind
  owner_agent_id: number | null
  owner_user_id: number | null
  created_by_kind: CalendarOwnerKind
  created_by_agent_id: number | null
  created_by_user_id: number | null
  title: string
  note: string
  trigger_kind: CalendarTriggerKind
  scheduled_at: string
  timezone: string
  recurrence_kind: CalendarRecurrenceKind
  recurrence_interval_minutes: number | null
  recurrence_cron: string | null
  repeat_until_ack_minutes: number | null
  status: CalendarEventStatus
  linked_task_id: number | null
  linked_message_id: number | null
  linked_channel_id: number | null
  source: "manual" | "agent" | "wakeup" | "auto"
  delivered_at: string | null
  acknowledged_at: string | null
  closing_note: string | null
  snoozed_until: string | null
  delivery_count: number
  last_error: string | null
  created_at: string
  updated_at: string
  next_scheduled_at?: string | null
  comments?: CalendarEventComment[]
}

export type CalendarAgenda = {
  server_time: string
  due_now: CalendarEvent[]
  next_up: CalendarEvent[]
}

export type CalendarCreateInput = {
  title: string
  note?: string
  trigger_kind?: CalendarTriggerKind
  scheduled_at?: string
  in_minutes?: number
  timezone?: string
  recurrence_kind?: CalendarRecurrenceKind
  recurrence_interval_minutes?: number
  recurrence_cron?: string
  repeat_until_ack_minutes?: number
  owner_kind?: CalendarOwnerKind
  target_agent_id?: number
  linked_task_id?: number
  source?: "manual" | "agent" | "wakeup" | "auto"
}

const base = (projectId: number) => `${API_BASE_URL}/api/taskflow/calendar/${projectId}`

async function fail(res: Response, fallback: string): Promise<never> {
  const b = (await res.json().catch(() => null)) as { error?: string; detail?: string } | null
  throw new Error(b?.detail ?? b?.error ?? `${fallback} (${res.status})`)
}

export async function listCalendarEvents(
  projectId: number,
  opts: { status?: string; owner_kind?: CalendarOwnerKind; include_closed?: boolean; from?: string; to?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<CalendarEvent[]> {
  const sp = new URLSearchParams()
  if (opts.status) sp.set("status", opts.status)
  if (opts.owner_kind) sp.set("owner_kind", opts.owner_kind)
  if (opts.include_closed) sp.set("include_closed", "true")
  if (opts.from) sp.set("from", opts.from)
  if (opts.to) sp.set("to", opts.to)
  if (opts.limit) sp.set("limit", String(opts.limit))
  const qs = sp.toString() ? `?${sp.toString()}` : ""
  const res = await fetch(`${base(projectId)}${qs}`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load calendar events")
  return ((await res.json()) as { events?: CalendarEvent[] }).events ?? []
}

export async function getCalendarAgenda(projectId: number, signal?: AbortSignal): Promise<CalendarAgenda> {
  const res = await fetch(`${base(projectId)}/agenda`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load agenda")
  return (await res.json()) as CalendarAgenda
}

export async function createCalendarEvent(projectId: number, input: CalendarCreateInput): Promise<CalendarEvent> {
  const res = await fetch(
    base(projectId),
    withBearer({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
  )
  if (!res.ok) return fail(res, "Couldn't create calendar event")
  return (await res.json()) as CalendarEvent
}

export async function ackCalendarEvent(projectId: number, eventId: number, closingNote?: string): Promise<CalendarEvent> {
  const res = await fetch(
    `${base(projectId)}/events/${eventId}/ack`,
    withBearer({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(closingNote?.trim() ? { closing_note: closingNote.trim() } : {}) }),
    }),
  )
  if (!res.ok) return fail(res, "Couldn't acknowledge event")
  return (await res.json()) as CalendarEvent
}

export async function snoozeCalendarEvent(projectId: number, eventId: number, minutes = 15): Promise<CalendarEvent> {
  const res = await fetch(
    `${base(projectId)}/events/${eventId}/snooze`,
    withBearer({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minutes }) }),
  )
  if (!res.ok) return fail(res, "Couldn't snooze event")
  return (await res.json()) as CalendarEvent
}

export async function cancelCalendarEvent(projectId: number, eventId: number): Promise<CalendarEvent> {
  const res = await fetch(`${base(projectId)}/events/${eventId}/cancel`, withBearer({ method: "POST" }))
  if (!res.ok) return fail(res, "Couldn't cancel event")
  return (await res.json()) as CalendarEvent
}

export async function getCalendarEvent(projectId: number, eventId: number, signal?: AbortSignal): Promise<CalendarEvent> {
  const res = await fetch(`${base(projectId)}/events/${eventId}`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load event details")
  return (await res.json()) as CalendarEvent
}

export async function postCalendarEventComment(
  projectId: number,
  eventId: number,
  body_markdown: string,
): Promise<{ comment: CalendarEventComment | null; comments: CalendarEventComment[] }> {
  const res = await fetch(
    `${base(projectId)}/events/${eventId}/comment`,
    withBearer({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body_markdown }),
    }),
  )
  if (!res.ok) return fail(res, "Couldn't post comment")
  return (await res.json()) as { comment: CalendarEventComment | null; comments: CalendarEventComment[] }
}

export async function runNowCalendarEvent(projectId: number, eventId: number): Promise<CalendarEvent> {
  const res = await fetch(`${base(projectId)}/events/${eventId}/run-now`, withBearer({ method: "POST" }))
  if (!res.ok) return fail(res, "Couldn't run event now")
  return (await res.json()) as CalendarEvent
}
