/// The task page's sections (design: task.html). Each reads live data and says
/// plainly when it has none; sections whose backend isn't built yet (approval
/// gate, handoff, code/CI, lease) are not drawn at all.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { CircleCheckIcon, CircleDotIcon, CircleXIcon, ClockIcon, FileTextIcon, GitPullRequestIcon, LinkIcon, PencilIcon, PlusIcon, StickyNoteIcon, Trash2Icon, UploadIcon } from "lucide-react"
import { toast } from "sonner"

import type { TaskflowWorkspace } from "@/lib/taskflow-api"
import { MarkdownRenderer } from "@/components/markdown-renderer"
import { MessageAttachments } from "@/components/message-attachments"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { getTaskAttachments } from "@/lib/live-mappers"
import { createTaskflowTaskRelationChecked, deleteTaskflowTaskRelation } from "@/lib/taskflow-api"
import type { Task } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { guessModel } from "../components/actor-models"
import { timeAgo } from "../lib/time"
import { fetchTaskEvidence, type Evidence } from "./task-api"
import { bucketCostLabel, fetchTaskUsage, tokens, totalTokens, type TaskUsageResponse } from "../usage/usage-api"
import { advanceTaskWorkflow, assignTaskWorkflow, fetchTaskHandoff, fetchWorkflows, setTaskHandoff } from "@/lib/taskflow-api"
import type { TaskflowTask, TaskflowWorkflow } from "@/api/client"
import { ciSummary, groupRelations, parseTaskNumber, RELATION_LABEL, relationToCreate, taskTimeline, type RelationGroup } from "./task-logic"
import { TaskLink } from "../components/task-link"

export function Section({ title, count, action, children, className }: { title: string; count?: number; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-xl border border-border bg-card p-4", className)} aria-label={title}>
      <div className="mb-3 flex items-center gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {count != null ? <span className="text-xs tabular-nums text-muted-foreground">{count}</span> : null}
        {action ? <div className="ml-auto flex items-center gap-1">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

export function DescriptionSection({ task, onSave }: { task: Task; onSave: (markdown: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(task.description ?? "")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await onSave(draft.trim())
      setEditing(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the description.")
    } finally {
      setSaving(false)
    }
  }
  return (
    <Section
      title="Description"
      action={
        editing ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Edit description"
            onClick={() => {
              setDraft(task.description ?? "")
              setEditing(true)
            }}
          >
            <PencilIcon />
          </Button>
        )
      }
    >
      {editing ? (
        <div className="space-y-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={10} autoFocus className="font-mono text-sm" aria-label="Description (markdown)" />
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={saving}>
              {saving ? <Spinner /> : null}
              Save
            </Button>
          </div>
        </div>
      ) : task.description?.trim() ? (
        <MarkdownRenderer content={task.description} className="text-sm" />
      ) : (
        <p className="text-sm text-muted-foreground">No description yet. Agents read this first, so a sentence on what "done" means helps.</p>
      )}
    </Section>
  )
}

export function NotesSection({ notes }: { notes: string | undefined }) {
  if (!notes?.trim()) return null
  return (
    <Section title="Notes" action={<StickyNoteIcon className="size-4 text-muted-foreground" aria-hidden />}>
      <MarkdownRenderer content={notes} compact className="text-sm" />
    </Section>
  )
}

function evidenceIcon(e: Evidence) {
  if (e.kind === "pull_request") return <GitPullRequestIcon className="size-4 text-review" aria-hidden />
  if (e.kind === "attachment" || e.kind === "note") return <FileTextIcon className="size-4 text-muted-foreground" aria-hidden />
  if (e.passed === false) return <CircleXIcon className="size-4 text-failed" aria-hidden />
  return <CircleCheckIcon className="size-4 text-done" aria-hidden />
}

function evidenceDetail(e: Evidence): string | null {
  const s = e.stats
  const parts: string[] = []
  if (s.additions != null || s.deletions != null) parts.push(`+${s.additions ?? 0} / -${s.deletions ?? 0}`)
  if (s.files != null) parts.push(`${s.files} ${s.files === 1 ? "file" : "files"}`)
  if (s.duration_ms != null) parts.push(`${Math.round(s.duration_ms / 1000)}s`)
  if (e.attachment) parts.push(e.attachment.filename)
  return parts.length ? parts.join(", ") : null
}

export function EvidenceSection({ taskId }: { taskId: number }) {
  const [rows, setRows] = useState<Evidence[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const ctl = new AbortController()
    fetchTaskEvidence(taskId, ctl.signal)
      .then((r) => {
        setRows(r)
        setError(null)
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : "Couldn't load the evidence.")
      })
    return () => ctl.abort()
  }, [taskId])

  if (rows && rows.length === 0 && !error) return null
  return (
    <Section title="Evidence for review" count={rows?.length} action={<Badge variant="outline" title="The server records who said it, not whether it's true">Self-reported</Badge>}>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {/* #1093: a row-shaped placeholder, not a spinner, so nothing jumps when it lands. */}
      {!rows && !error ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading evidence">
          <Skeleton className="h-5 w-3/4" />
          <Skeleton className="h-5 w-1/2" />
        </div>
      ) : null}
      {rows?.length ? (
        <ul className="space-y-2">
          {rows.map((e) => (
            <li key={e.id} className="flex items-start gap-2.5 text-sm">
              <span className="mt-0.5">{evidenceIcon(e)}</span>
              <span className="min-w-0 flex-1">
                {e.url ? (
                  <a href={e.url} target="_blank" rel="noreferrer noopener" className="font-medium underline-offset-2 hover:underline">
                    {e.label}
                  </a>
                ) : (
                  <span className="font-medium">{e.label}</span>
                )}
                <span className="block text-xs text-muted-foreground">
                  {[evidenceDetail(e), `from ${e.author_label}`].filter(Boolean).join(" · ")}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  )
}

/// #1130: what this task cost, self-reported by the agents who worked it
/// (token counts, priced server-side; the last 14 days, the endpoint's
/// default range). Hidden entirely when nothing was ever reported.
export function UsageSection({ taskId, live }: { taskId: number; live: TaskflowWorkspace | null }) {
  const [data, setData] = useState<TaskUsageResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const ctl = new AbortController()
    fetchTaskUsage(taskId, {}, ctl.signal)
      .then((r) => {
        setData(r)
        setError(null)
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : "Couldn't load usage.")
      })
    return () => ctl.abort()
  }, [taskId])

  if (data && data.total.reports === 0 && !error) return null
  const agentName = (key: string) => live?.agents.find((a) => String(a.id) === key)?.display_name ?? `Agent ${key}`
  return (
    <Section title="Usage" count={data?.total.reports}>
      {error ? <p className="text-sm text-muted-foreground">{error}</p> : null}
      {!data && !error ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading usage">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-5 w-1/2" />
        </div>
      ) : null}
      {data && data.total.reports > 0 ? (
        <>
          <p className="text-sm">
            <span className="font-medium tabular-nums">{bucketCostLabel(data.total)}</span>{" "}
            <span className="text-muted-foreground">
              across {data.by_agent.length} {data.by_agent.length === 1 ? "agent" : "agents"} · {tokens(totalTokens(data.total))} tokens · last 14 days
            </span>
          </p>
          {data.by_agent.length > 1 ? (
            <ul className="mt-2 space-y-1 text-sm">
              {data.by_agent.map((g) => (
                <li key={g.key} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{agentName(g.key)}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{tokens(totalTokens(g.usage))}</span>
                  <span className="font-medium tabular-nums">{bucketCostLabel(g.usage)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {data.total.unpriced_reports > 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {data.total.unpriced_reports} of {data.total.reports} reports had no price for their model; their cost isn&apos;t included.
            </p>
          ) : null}
        </>
      ) : null}
    </Section>
  )
}

/// #1128: the server-verified CI verdict for this task's branch/PR, cached by
/// the github plugin's sweep. Kept visibly separate from Evidence above,
/// which is self-reported. Hidden until a branch/PR is attached.
export function CiSection({ raw }: { raw: TaskflowTask | undefined }) {
  const now = useLivenessNow()
  const ci = ciSummary(raw)
  const ref = raw?.github_pr_number ? `PR #${raw.github_pr_number}` : raw?.github_branch ? `branch ${raw.github_branch}` : null
  if (!ci && !ref) return null
  const icon =
    ci?.state === "failing" ? (
      <CircleXIcon className="size-4 text-failed" aria-hidden />
    ) : ci?.state === "pending" ? (
      <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
    ) : (
      <CircleCheckIcon className="size-4 text-done" aria-hidden />
    )
  return (
    <Section title="CI" action={<Badge variant="outline" title="Fetched from GitHub by the server and cached — unlike self-reported evidence">From GitHub</Badge>}>
      {ci ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {icon}
          <span className="font-medium">{ci.label}</span>
          {ci.checkedAt ? <span className="text-xs text-muted-foreground">checked {timeAgo(ci.checkedAt, now) ?? "just now"}</span> : null}
          {ci.url ? (
            <a href={ci.url} target="_blank" rel="noreferrer" className="text-xs font-medium underline underline-offset-2 hover:text-foreground">
              View
            </a>
          ) : null}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">No CI result yet — the background sweep checks every few minutes.</p>
      )}
      {ref ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {ref}
          {raw?.github_repo ? ` · ${raw.github_repo}` : ""}
        </p>
      ) : null}
    </Section>
  )
}

/// #1498: the task's structured handoff — state, branch/PRs, what was
/// verified, next step, open questions — read first by whoever picks this up
/// next (and embedded in `get_task` for agents). Append-only history
/// server-side; saving writes a new version.
export function HandoffSection({ taskId }: { taskId: number }) {
  const now = useLivenessNow()
  const [handoff, setHandoff] = useState<Awaited<ReturnType<typeof fetchTaskHandoff>>>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const current = await fetchTaskHandoff(taskId, signal)
      setHandoff(current)
      setLoaded(true)
      setError(null)
    } catch (e: unknown) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : "Couldn't load the handoff.")
    }
  }, [taskId])

  useEffect(() => {
    const ctl = new AbortController()
    fetchTaskHandoff(taskId, ctl.signal)
      .then((current) => {
        setHandoff(current)
        setLoaded(true)
        setError(null)
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : "Couldn't load the handoff.")
      })
    return () => ctl.abort()
  }, [taskId])

  async function save() {
    setSaving(true)
    setError(null)
    try {
      await setTaskHandoff(taskId, draft.trim())
      setEditing(false)
      await load()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Couldn't save the handoff.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section
      title="Handoff"
      action={
        !editing ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => {
              setDraft(handoff?.body_markdown ?? "")
              setEditing(true)
            }}
          >
            <PencilIcon className="size-3.5" />
            {handoff ? "Update" : "Write"}
          </Button>
        ) : null
      }
    >
      {error && !editing ? <p className="text-sm text-muted-foreground">{error}</p> : null}
      {!loaded && !error ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading handoff">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-5 w-1/2" />
        </div>
      ) : null}
      {editing ? (
        <div className="grid gap-2">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={6}
            maxLength={8000}
            placeholder={"State: …\nBranch/PR: …\nVerified: …\nNext: …\nOpen: …"}
            aria-label="Handoff"
            autoFocus
          />
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <div className="flex gap-2">
            <Button size="sm" disabled={saving} onClick={() => void save()}>
              Save handoff
            </Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : handoff ? (
        <>
          <MarkdownRenderer content={handoff.body_markdown} compact className="text-sm" />
          <p className="mt-2 text-xs text-muted-foreground">
            {handoff.author_label}
            {handoff.created_at ? ` · ${timeAgo(handoff.created_at, now)?.toLowerCase()}` : ""}
          </p>
        </>
      ) : loaded ? (
        <p className="text-sm text-muted-foreground">No handoff yet — leave one for whoever picks this up next.</p>
      ) : null}
    </Section>
  )
}

/// #1475: the workflow this task is being worked through — its steps with
/// done/current/upcoming state, an assign picker when unassigned, and
/// advance (next step, or complete past the last).
export function WorkflowSection({ taskId, raw, projectId }: { taskId: number; raw: TaskflowTask | undefined; projectId: number }) {
  const [workflows, setWorkflows] = useState<TaskflowWorkflow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [pick, setPick] = useState("")
  const [busy, setBusy] = useState(false)
  const [localStep, setLocalStep] = useState<string | null>(raw?.workflow_step ?? null)
  const [seenStep, setSeenStep] = useState<string | null>(raw?.workflow_step ?? null)
  if ((raw?.workflow_step ?? null) !== seenStep) {
    setSeenStep(raw?.workflow_step ?? null)
    setLocalStep(raw?.workflow_step ?? null)
  }

  useEffect(() => {
    const ctl = new AbortController()
    fetchWorkflows(projectId, ctl.signal)
      .then((rows) => {
        setWorkflows(rows)
        setLoadError(null)
      })
      .catch((e: unknown) => {
        if (!ctl.signal.aborted) setLoadError(e instanceof Error ? e.message : "Couldn't load workflows.")
      })
    return () => ctl.abort()
  }, [projectId])

  const workflow = workflows?.find((w) => w.id === raw?.workflow) ?? null
  const steps = workflow?.steps ?? []
  const currentIdx = steps.findIndex((s) => s.key === localStep)
  const nextStep = currentIdx >= 0 && currentIdx + 1 < steps.length ? steps[currentIdx + 1] : null

  async function act(run: () => Promise<TaskflowTask>, done: string) {
    setBusy(true)
    setLoadError(null)
    try {
      const saved = await run()
      setLocalStep(saved.workflow_step ?? null)
      toast.success(done)
    } catch (e: unknown) {
      setLoadError(e instanceof Error ? e.message : "That didn't work.")
    } finally {
      setBusy(false)
    }
  }

  if (!raw) return null
  return (
    <Section title="Workflow" count={workflow ? currentIdx + 1 || undefined : undefined}>
      {loadError && workflows ? <p className="text-sm text-destructive">{loadError}</p> : null}
      {!workflows && !loadError ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading workflows">
          <Skeleton className="h-5 w-2/3" />
        </div>
      ) : null}
      {workflows && !raw.workflow ? (
        workflows.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <Select items={Object.fromEntries(workflows.map((w) => [String(w.id), w.name]))} value={pick} onValueChange={(v) => setPick(v ?? "")}>
              <SelectTrigger className="h-9 w-56" aria-label="Workflow">
                <SelectValue placeholder="Pick a workflow…" />
              </SelectTrigger>
              <SelectContent>
                {workflows.map((w) => (
                  <SelectItem key={w.id} value={String(w.id)}>
                    {w.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              size="sm"
              disabled={!pick || busy}
              onClick={() => void act(() => assignTaskWorkflow(taskId, Number(pick)), "Workflow assigned")}
            >
              Assign
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No workflow definitions in this project yet — define one (MCP create_workflow) to work tasks through a checklist.</p>
        )
      ) : null}
      {workflow ? (
        <>
          <p className="text-sm font-medium">{workflow.name}</p>
          <ul className="mt-2 space-y-1.5">
            {steps.map((s, i) => {
              const state = currentIdx < 0 ? "upcoming" : i < currentIdx ? "done" : i === currentIdx ? "current" : "upcoming"
              return (
                <li key={s.key} className="flex items-start gap-2 text-sm">
                  {state === "done" ? (
                    <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-done" aria-hidden />
                  ) : state === "current" ? (
                    <CircleDotIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                  ) : (
                    <span className="mt-0.5 inline-block size-4 shrink-0 rounded-full border border-muted-foreground/40" aria-hidden />
                  )}
                  <span className={cn(state === "upcoming" && "text-muted-foreground", state === "current" && "font-medium")}>
                    {s.title}
                    {s.detail ? <span className="block text-xs text-muted-foreground">{s.detail}</span> : null}
                  </span>
                </li>
              )
            })}
          </ul>
          <div className="mt-3">
            <Button size="sm" disabled={busy} onClick={() => void act(() => advanceTaskWorkflow(taskId), nextStep ? `Moved to ${nextStep.title}` : "Workflow complete")}>
              {busy ? <Spinner /> : null}
              {nextStep ? `Mark “${steps[currentIdx]?.title}” done — next: ${nextStep.title}` : "Complete workflow"}
            </Button>
          </div>
        </>
      ) : null}
      {loadError && !workflows ? <p className="text-sm text-muted-foreground">{loadError}</p> : null}
    </Section>
  )
}

export function FilesSection({ task, live, offBoard, onUpload }: { task: Task; live: TaskflowWorkspace | null; offBoard: boolean; onUpload: (files: File[]) => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const files = live ? getTaskAttachments(task, live) : []
  return (
    <Section
      title="Files"
      count={offBoard ? undefined : files.length}
      action={
        <>
          <input
            ref={input}
            type="file"
            multiple
            className="sr-only"
            aria-label="Attach files"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? [])
              e.target.value = ""
              if (!picked.length) return
              setUploading(true)
              void onUpload(picked).finally(() => setUploading(false))
            }}
          />
          <Button variant="ghost" size="sm" onClick={() => input.current?.click()} disabled={uploading}>
            {uploading ? <Spinner /> : <UploadIcon />}
            Attach
          </Button>
        </>
      }
    >
      {files.length ? (
        <MessageAttachments attachments={files} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {offBoard ? "Files for this task haven't loaded." : "No files yet."} Agents attach with <code className="font-mono text-xs">update_task files=[…]</code>, up to 25 MB each.
        </p>
      )}
    </Section>
  )
}

const ADDABLE: RelationGroup[] = ["blocks", "blocked_by", "duplicates", "related", "parent", "children"]

export function RelationsSection({ task, live, titleOf }: { task: Task; live: TaskflowWorkspace | null; projectId: number; titleOf: (id: number) => string | null }) {
  const id = Number(task.id)
  const groups = groupRelations(live?.taskRelations ?? [], id)
  const [kind, setKind] = useState<RelationGroup>("related")
  const [target, setTarget] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const any = Object.values(groups).some((g) => g.length)

  const add = async (e: FormEvent) => {
    e.preventDefault()
    const other = parseTaskNumber(target)
    if (other == null) return setError("Type a task number, like #720.")
    if (other === id) return setError("A task can't link to itself.")
    if (groups[kind].some((r) => r.other === other)) return setError(`Already linked: ${RELATION_LABEL[kind].toLowerCase()} #${other}.`)
    setBusy(true)
    setError(null)
    try {
      // #1129: the checked create — a cycle-closing `blocks` edge returns the
      // server's reason, shown verbatim below.
      await createTaskflowTaskRelationChecked(id, relationToCreate(kind, id, other))
      setTarget("")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add the link.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Section title="Relations">
      {any ? (
        <dl className="space-y-2 text-sm">
          {(Object.keys(groups) as RelationGroup[])
            .filter((g) => groups[g].length)
            .map((g) => (
              <div key={g} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2">
                <dt className="text-muted-foreground">{RELATION_LABEL[g]}</dt>
                <dd className="space-y-1">
                  {groups[g].map((r) => (
                    <div key={r.relationId} className="group/rel flex items-center gap-2">
                      <TaskLink task={r.other} className="min-w-0 truncate underline-offset-2 hover:underline">
                        <span className="font-mono text-xs text-muted-foreground">#{r.other}</span> {titleOf(r.other) ?? ""}
                      </TaskLink>
                      <button
                        type="button"
                        className="ml-auto rounded p-0.5 text-muted-foreground opacity-0 group-hover/rel:opacity-100 hover:text-destructive focus-visible:opacity-100"
                        aria-label={`Remove the link to #${r.other}`}
                        onClick={() => void deleteTaskflowTaskRelation(r.relationId).catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't remove the link."))}
                      >
                        <Trash2Icon className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </dd>
              </div>
            ))}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">Not linked to other tasks.</p>
      )}
      <form onSubmit={add} className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Select items={RELATION_LABEL} value={kind} onValueChange={(v) => setKind((v ?? "related") as RelationGroup)}>
          <SelectTrigger className="h-8 w-36" aria-label="Relation type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ADDABLE.map((g) => (
              <SelectItem key={g} value={g}>
                {RELATION_LABEL[g]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="relative min-w-0 flex-1">
          <LinkIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Task number, e.g. #720" aria-label="Task to link" className="h-8 pl-8" />
        </div>
        <Button type="submit" size="sm" variant="outline" disabled={busy || !target.trim()}>
          {busy ? <Spinner /> : <PlusIcon />}
          Add
        </Button>
        {error ? <p className="w-full text-sm text-destructive">{error}</p> : null}
      </form>
    </Section>
  )
}

export function TimelineSection({ taskId, live, offBoard, onComment }: { taskId: number; live: TaskflowWorkspace | null; offBoard: boolean; onComment: (body: string) => Promise<void> }) {
  const now = useLivenessNow()
  const [tab, setTab] = useState<"all" | "comments">("all")
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lines = taskTimeline(live?.taskActivity ?? [], taskId, tab === "comments")
  const agents = live?.agents ?? []

  const send = async () => {
    const body = draft.trim()
    if (!body) return
    setSending(true)
    setError(null)
    try {
      await onComment(body)
      setDraft("")
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't post the comment.")
    } finally {
      setSending(false)
    }
  }

  return (
    <Section
      title="Comments and activity"
      action={
        <Tabs value={tab} onValueChange={(v) => setTab(v as "all" | "comments")}>
          <TabsList className="h-7">
            <TabsTrigger value="all" className="text-xs">
              All
            </TabsTrigger>
            <TabsTrigger value="comments" className="text-xs">
              Comments
            </TabsTrigger>
          </TabsList>
        </Tabs>
      }
    >
      {lines.length ? (
        <ol className="space-y-3">
          {lines.map((l) => {
            const agent = l.agent ? agents.find((a) => a.display_name === l.who) : undefined
            return (
              <li key={l.id} className="flex gap-2.5">
                <ActorAvatar model={l.agent ? (guessModel(agent?.runtime) ?? guessModel(l.who)) : null} name={l.who} size="xs" className="mt-0.5" />
                <div className="min-w-0 flex-1 text-sm">
                  <p>
                    <span className="font-medium">{l.who}</span> <span className="text-muted-foreground">{l.verb}</span>{" "}
                    <time className="text-xs text-muted-foreground" dateTime={l.at ?? undefined} title={l.at ? new Date(l.at).toLocaleString() : undefined}>
                      {timeAgo(l.at, now)}
                    </time>
                  </p>
                  {l.body ? (
                    l.comment ? (
                      <div className="mt-1 rounded-lg bg-muted/50 px-3 py-2">
                        <MarkdownRenderer content={l.body} compact className="text-sm" />
                      </div>
                    ) : (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">{l.body.replace(/\s+/g, " ")}</p>
                    )
                  ) : null}
                </div>
              </li>
            )
          })}
        </ol>
      ) : (
        <p className="text-sm text-muted-foreground">{offBoard ? "Activity for this task hasn't loaded." : tab === "comments" ? "No comments yet." : "No activity yet."}</p>
      )}
      <div className="mt-4 space-y-2 border-t border-border pt-3">
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send()
            }
          }}
          rows={2}
          placeholder="Comment. Markdown works; #TSK and #MSG links become chips."
          aria-label="Comment"
        />
        {error ? (
          <Alert variant="destructive" className="rounded-lg">
            <AlertDescription className="text-foreground">{error}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Ctrl+Enter to send</span>
          <Button size="sm" onClick={() => void send()} disabled={sending || !draft.trim()}>
            {sending ? <Spinner /> : null}
            Comment
          </Button>
        </div>
      </div>
    </Section>
  )
}
