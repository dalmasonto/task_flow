/// The project dashboard: what state the work is in, who is doing it, how fast
/// it moves and what it costs. Every number is live data (board totals, the
/// loaded tasks, the stats and usage endpoints, presence); where something is
/// not tracked, the card says so instead of inventing a value.
import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { ActivityIcon, AlertTriangleIcon, ArrowRightIcon, CircleDotIcon, CoinsIcon, EyeIcon, HelpCircleIcon, ScaleIcon, UsersIcon } from "lucide-react"

import type { TaskflowTaskActivity } from "@/api/client"
import { Skeleton } from "@/components/ui/skeleton"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { fetchProjectStats, taskflowApi, taskflowTables } from "@/lib/taskflow-api"
import type { Task } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

import { verbOf } from "../activity/activity-logic"
import { agentRows } from "../agents/agents-logic"
import { useAgentSlices } from "../agents/use-agent-slices"
import { useStatusCounts } from "../board/use-status-counts"
import { ActorAvatar } from "../components/actor-avatar"
import { guessModel } from "../components/actor-models"
import { StatusChip } from "../components/status-chip"
import { STATUS_LABEL, STATUS_TONE } from "../components/status-tones"
import { TaskLink } from "../components/task-link"
import { fetchInbox, type InboxItem } from "../inbox/inbox-api"
import { statusOf } from "../lib/task-status"
import { timeAgo } from "../lib/time"
import { useLoad } from "../lib/use-load"
import { lastDays } from "../overview/overview-logic"
import { V3Shell } from "../shell/V3Shell"
import { fetchUsage, money } from "../usage/usage-api"
import { useWorkspace } from "../workspace"
import { DashboardTitle } from "./DashboardTitle"
import { StateView } from "../components/state-view"

type Status = "not_started" | "in_progress" | "paused" | "blocked" | "partial_done" | "done"
/// The states a card is drawn for, in the order work flows.
const LANES: Status[] = ["in_progress", "partial_done", "blocked", "not_started"]
const OPEN: Status[] = ["not_started", "in_progress", "paused", "blocked", "partial_done"]
/// Status fills (the app's status palette, always shown with a label).
const FILL: Record<Status, string> = { not_started: "bg-idle", in_progress: "bg-running", paused: "bg-muted-foreground/40", blocked: "bg-blocked", partial_done: "bg-review", done: "bg-done" }
const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, normal: 2, low: 3 }

function Card({ title, icon, action, className, children }: { title: string; icon?: ReactNode; action?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={cn("flex min-w-0 flex-col rounded-xl border border-border bg-card", className)}>
      <header className="flex items-center gap-2 px-4 pt-4 pb-2">
        {icon ? <span className="text-muted-foreground [&_svg]:size-4">{icon}</span> : null}
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
        {action}
      </header>
      <div className="min-h-0 flex-1 px-4 pb-4">{children}</div>
    </section>
  )
}

function More({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
      {children}
      <ArrowRightIcon className="size-3" />
    </Link>
  )
}

function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: string }) {
  return (
    <div className="rounded-xl border border-border bg-card px-4 py-3">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {tone ? <span className={cn("size-2 rounded-full", tone)} aria-hidden /> : null}
        {label}
      </p>
      <p className="mt-1 text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
      {hint ? <p className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

/// A single-series column chart: bars from the baseline, hover shows the value.
function Columns({ data, label, format = String }: { data: { key: string; label: string; value: number }[]; label: string; format?: (n: number) => string }) {
  const peak = Math.max(1, ...data.map((d) => d.value))
  return (
    <figure>
      <div className="flex h-32 items-end gap-[2px]" role="img" aria-label={label}>
        {data.map((d) => (
          <div key={d.key} className="group relative flex h-full flex-1 flex-col justify-end" title={`${d.label}: ${format(d.value)}`}>
            <div className={cn("rounded-t-[4px] bg-primary/80 transition-colors group-hover:bg-primary", d.value === 0 && "bg-muted")} style={{ height: d.value ? `${Math.max(4, (d.value / peak) * 100)}%` : "2px" }} />
          </div>
        ))}
      </div>
      <figcaption className="mt-1.5 flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>{data[0]?.label}</span>
        <span>{data[data.length - 1]?.label}</span>
      </figcaption>
    </figure>
  )
}

function needText(i: InboxItem): { icon: ReactNode; text: string; to: string } | null {
  switch (i.kind) {
    case "prompt":
      return { icon: <HelpCircleIcon />, text: `${i.agent_label ?? "An agent"} asks: ${i.question.split("\n")[0]}`, to: `/chat?agent=${i.agent}` }
    case "decision":
      return { icon: <ScaleIcon />, text: i.question, to: `/decisions?key=${encodeURIComponent(i.key)}` }
    case "review_request":
      return { icon: <EyeIcon />, text: `Review #${i.task} for ${i.requester_label}`, to: "/reviews" }
    case "question":
      return { icon: <HelpCircleIcon />, text: `${i.sender_label}: ${i.snippet}`, to: `/chat?channel=${i.channel}` }
    case "mention":
      return { icon: <CircleDotIcon />, text: `${i.sender_label} mentioned you: ${i.snippet}`, to: `/chat?channel=${i.channel}` }
    default:
      return null
  }
}

export function DashboardPage() {
  useAgentSlices()
  const { live, projectTasks, board } = useWorkspace()
  const now = useLivenessNow()
  const project = live?.project.id ?? null
  const totals = useStatusCounts()
  const stats = useLoad(project ? `dash-stats-${project}` : null, () => fetchProjectStats(project!, "30d"))
  const dayKey = new Date(now).toDateString()
  const from14 = new Date(new Date(dayKey).getTime() - 13 * 86_400_000)
  const usage = useLoad(project ? `dash-usage-${project}-${dayKey}` : null, (s) => fetchUsage(project!, { from: from14, group: "day" }, s))
  const inbox = useLoad(project ? `dash-inbox-${project}` : null, (s) => fetchInbox("needs_you", project, s))
  const recent = useLoad(project ? `dash-recent-${project}` : null, () =>
    taskflowApi
      .from(taskflowTables.taskActivity)
      .filter({ project: project! })
      .orderBy("-created_at", "-id")
      .param("page_size", 8)
      .list()
      .then((r) => r.results as TaskflowTaskActivity[]),
  )

  const count = (s: Status) => totals[s] ?? 0
  const open = OPEN.reduce((n, s) => n + count(s), 0)
  const agents = live ? agentRows(live.agents, live.agentSessions, live.tasks, now) : []
  const online = agents.filter((a) => a.state !== "offline")
  const members = (live?.members ?? []).filter((m) => m.status === "active")

  // Tasks under each state card: the loaded ones, most urgent first.
  const byStatus = (s: Status) =>
    projectTasks
      .filter((t) => statusOf(t) === s)
      .sort((a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || Number(b.id) - Number(a.id))

  // Open work per assignee, split by status (loaded tasks).
  const load = new Map<string, Partial<Record<Status, number>>>()
  for (const t of projectTasks) {
    const s = statusOf(t) as Status
    if (!OPEN.includes(s)) continue
    const who = t.owner || "Unassigned"
    const row = load.get(who) ?? {}
    row[s] = (row[s] ?? 0) + 1
    load.set(who, row)
  }
  const loadRows = [...load.entries()]
    .map(([who, r]) => ({ who, r, total: OPEN.reduce((n, s) => n + (r[s] ?? 0), 0) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 8)
  const loadPeak = Math.max(1, ...loadRows.map((r) => r.total))

  const closed = stats.data ? lastDays(stats.data.tasks_closed_by_day, 30, new Date(now)) : []
  const closed30 = closed.reduce((n, d) => n + d.count, 0)
  const spendDays = lastDays(
    (usage.data?.groups ?? []).map((g) => ({ day: g.key.slice(0, 10), count: g.usage.cost_micros })),
    14,
    new Date(now),
  )
  const reports = usage.data?.total.reports ?? 0
  const worked = [...(stats.data?.worked_per_member ?? [])].sort((a, b) => b.seconds - a.seconds).slice(0, 6)
  const workedPeak = Math.max(1, ...worked.map((w) => w.seconds))
  const hours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`)
  const needs = (inbox.data?.items ?? []).map((i) => ({ i, n: needText(i) })).filter((x) => x.n).slice(0, 5)

  return (
    <V3Shell title={<DashboardTitle tab="overview" />}>
      <div className="mx-auto grid max-w-7xl gap-5">
        {/* Headline numbers */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat label="Open tasks" value={open} hint={`${board.total} in total`} />
          <Stat label="In progress" value={count("in_progress")} tone="bg-running" hint={`${online.length} agents online`} />
          <Stat label="Waiting on review" value={count("partial_done")} tone="bg-review" />
          <Stat label="Blocked" value={count("blocked")} tone="bg-blocked" />
          <Stat label="Closed, 30 days" value={stats.data ? closed30 : "…"} tone="bg-done" hint={stats.data ? `${(closed30 / 30).toFixed(1)} a day` : undefined} />
          <Stat
            label="Spend this month"
            value={usage.data ? money(usage.data.month.spend_micros) : "…"}
            hint={usage.data ? (reports ? `on track for ${money(usage.data.month.projected_micros)}` : "Not reported yet") : undefined}
          />
        </div>

        {/* Work by state: a card per state with its tasks */}
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {LANES.map((s) => {
            const tasks = byStatus(s)
            return (
              <Card key={s} title={STATUS_LABEL[s]} icon={<StatusChip tone={STATUS_TONE[s]} label="" className="px-0" />} action={<span className="text-sm font-semibold tabular-nums">{count(s)}</span>}>
                {tasks.length ? (
                  <ul className="-mx-1 grid grid-cols-[minmax(0,1fr)] gap-0.5">
                    {tasks.slice(0, 5).map((t: Task) => (
                      <li key={t.id}>
                        <TaskLink task={t.id} className="flex items-center gap-2 rounded-md px-1 py-1.5 text-sm hover:bg-muted/60">
                          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">#{t.id}</span>
                          <span className="min-w-0 flex-1 truncate">{t.title}</span>
                          {t.priority === "critical" || t.priority === "high" ? <AlertTriangleIcon className={cn("size-3.5 shrink-0", t.priority === "critical" ? "text-destructive" : "text-blocked")} aria-label={`${t.priority} priority`} /> : null}
                          {t.owner && t.owner !== "Unassigned" ? <ActorAvatar name={t.owner} model={guessModel(t.owner)} size="xs" /> : null}
                        </TaskLink>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="py-3 text-sm text-muted-foreground">Nothing {STATUS_LABEL[s].toLowerCase()}.</p>
                )}
                {count(s) > 5 ? <div className="mt-2"><More to="/board">{count(s) - Math.min(5, tasks.length)} more on the board</More></div> : null}
              </Card>
            )
          })}
        </div>

        {/* Pace and cost */}
        <div className="grid gap-3 lg:grid-cols-2">
          <Card title="Tasks closed per day" icon={<ActivityIcon />} action={<span className="text-xs text-muted-foreground">last 30 days</span>}>
            {stats.data ? closed30 ? <Columns data={closed.map((d) => ({ key: d.day, label: d.label, value: d.count }))} label="Tasks closed per day, last 30 days" /> : <StateView size="sm" icon={ActivityIcon} title="No tasks closed in the last 30 days" description="Closed tasks are charted here, a column per day." /> : <Skeleton className="h-36 w-full" />}
          </Card>
          <Card title="Agent spend per day" icon={<CoinsIcon />} action={<More to="/dashboard/usage">Usage</More>}>
            {!usage.data ? (
              <Skeleton className="h-36 w-full" />
            ) : reports ? (
              <Columns data={spendDays.map((d) => ({ key: d.day, label: d.label, value: d.count }))} label="Agent spend per day, last 14 days" format={(n) => money(n)} />
            ) : (
              <StateView size="sm" icon={CoinsIcon} title="No spend reported" description="Costs come from what agents report after each turn (token counts priced per model). Agents on the latest TaskFlow MCP report automatically." />
            )}
          </Card>
        </div>

        {/* Who carries the work */}
        <div className="grid gap-3 lg:grid-cols-2">
          <Card title="Open work by assignee" icon={<UsersIcon />}>
            {loadRows.length ? (
              <>
                <ul className="grid gap-2.5">
                  {loadRows.map((row) => (
                    <li key={row.who} className="grid grid-cols-[8rem_minmax(0,1fr)_2rem] items-center gap-2 text-sm">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ActorAvatar name={row.who} model={guessModel(row.who)} size="xs" />
                        <span className="truncate">{row.who}</span>
                      </span>
                      <span className="flex h-3 gap-[2px]" style={{ width: `${(row.total / loadPeak) * 100}%` }}>
                        {OPEN.filter((s) => row.r[s]).map((s) => (
                          <span key={s} className={cn("h-full first:rounded-l-[4px] last:rounded-r-[4px]", FILL[s])} style={{ flex: row.r[s] }} title={`${row.who}: ${row.r[s]} ${STATUS_LABEL[s].toLowerCase()}`} />
                        ))}
                      </span>
                      <span className="text-right text-xs text-muted-foreground tabular-nums">{row.total}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {OPEN.map((s) => (
                    <span key={s} className="inline-flex items-center gap-1.5">
                      <span className={cn("size-2 rounded-sm", FILL[s])} aria-hidden />
                      {STATUS_LABEL[s]}
                    </span>
                  ))}
                </div>
              </>
            ) : (
              <StateView size="sm" icon={CircleDotIcon} title="No open tasks" description="Everything on the board is closed, or nothing has been added yet." />
            )}
          </Card>
          <Card title="Time worked, last 30 days" icon={<ActivityIcon />}>
            {!stats.data ? (
              <Skeleton className="h-36 w-full" />
            ) : worked.length ? (
              <ul className="grid gap-2.5">
                {worked.map((w) => (
                  <li key={`${w.kind}${w.id}`} className="grid grid-cols-[8rem_minmax(0,1fr)_3.5rem] items-center gap-2 text-sm">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <ActorAvatar name={w.label} model={w.kind === "agent" ? guessModel(w.label) : null} size="xs" />
                      <span className="truncate">{w.label}</span>
                    </span>
                    <span className="h-3 rounded-[4px] bg-primary/80" style={{ width: `${Math.max(3, (w.seconds / workedPeak) * 100)}%` }} title={`${w.label}: ${hours(w.seconds)}`} />
                    <span className="text-right text-xs text-muted-foreground tabular-nums">{hours(w.seconds)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <StateView size="sm" icon={UsersIcon} title="No tracked time" description="Time is counted from task sessions, as people and agents work on tasks." />
            )}
          </Card>
        </div>

        {/* People, what needs you, what just happened */}
        <div className="grid gap-3 lg:grid-cols-3">
          <Card title={`Team · ${members.length} people, ${agents.length} agents`} icon={<UsersIcon />} action={<More to="/project/invites">Invite</More>}>
            <ul className="grid gap-2">
              {agents.slice(0, 6).map((a) => (
                <li key={`a${a.id}`} className="flex items-center gap-2 text-sm">
                  <ActorAvatar name={a.name} model={a.model} status={a.state === "offline" ? "offline" : "running"} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{a.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{a.task ? `#${a.task.id} ${a.task.title}` : a.state === "offline" ? (a.lastSeen ? `Seen ${timeAgo(a.lastSeen, now)}` : "Never connected") : "Online, idle"}</span>
                  </span>
                </li>
              ))}
              {members.slice(0, 6).map((m) => (
                <li key={`m${m.id}`} className="flex items-center gap-2 text-sm">
                  <ActorAvatar name={m.display_name} model={null} size="sm" />
                  <span className="min-w-0 flex-1 truncate">{m.display_name}</span>
                  <span className="text-xs text-muted-foreground capitalize">{m.role}</span>
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Needs you" icon={<HelpCircleIcon />} action={<span className="text-sm font-semibold tabular-nums">{inbox.data?.counts.needs_you ?? ""}</span>}>
            {!inbox.data ? (
              <Skeleton className="h-24 w-full" />
            ) : needs.length ? (
              <ul className="-mx-1 grid grid-cols-[minmax(0,1fr)] gap-0.5">
                {needs.map(({ i, n }, k) => (
                  <li key={k}>
                    <Link to={n!.to} className="flex items-start gap-2 rounded-md px-1 py-1.5 text-sm hover:bg-muted/60">
                      <span className="mt-0.5 text-muted-foreground [&_svg]:size-4">{n!.icon}</span>
                      <span className="min-w-0 flex-1 line-clamp-2">{n!.text}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(i.at, now)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <StateView size="sm" icon={EyeIcon} title="Nothing is waiting on you" description="Reviews, questions and decisions that need you are listed here." />
            )}
          </Card>
          <Card title="Recent activity" icon={<ActivityIcon />} action={<More to="/activity">All activity</More>}>
            {!recent.data ? (
              <Skeleton className="h-24 w-full" />
            ) : (
              <ul className="grid gap-2">
                {recent.data.map((r) => {
                  const { verb, tool } = verbOf(r.action)
                  const body = r.body_markdown?.trim()
                  return (
                    <li key={r.id} className="flex items-start gap-2 text-sm">
                      <ActorAvatar name={r.actor_label || "Someone"} model={r.actor_kind === "agent" ? guessModel(r.actor_label) : null} size="xs" />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-1">
                          <span className="font-medium">{r.actor_label || "Someone"}</span> {tool && body ? body.split("\n")[0] : verb}
                        </span>
                        <span className="text-xs text-muted-foreground">{r.created_at ? timeAgo(r.created_at, now) : ""}</span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </V3Shell>
  )
}
