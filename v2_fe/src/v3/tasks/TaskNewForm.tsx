/// The task form, for creating AND editing a task (design: task-new.html):
/// title, description and notes; status, priority, assignee (live agents and
/// people, with what each is busy on), operator, reviewers (one review request
/// each, #TSK1098, create only), due, estimate, review gate, repo and files.
/// A draft handed over from elsewhere (design "+ Task", chat) pre-fills a new
/// task; an existing task (`task`) pre-fills everything and saves as a patch.
///
/// Shown on its own page (/v3/tasks/new), in the right-hand detail sheet
/// (#5907 item 2) and in place of a task's detail when you edit it. The layout
/// follows the space it gets (container queries).
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { ChevronDownIcon, PaperclipIcon, PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import type { TaskflowTask } from "@/api/client"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { DatePicker } from "@/components/ui/date-picker"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { isAgentOnline, toLivePriority } from "@/lib/live-mappers"
import { type Priority } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { guessModel, type ModelId } from "../components/actor-models"
import { STATUS_LABEL } from "../components/status-tones"
import { STATUS_ORDER, type TaskStatus } from "../lib/task-status"
import { useWorkspace } from "../workspace"
import { requestReview } from "./task-api"
import { takeTaskSeed } from "./task-seed"

type Who = { key: string; kind: "user" | "agent"; id: number; name: string; model: ModelId | null; online: boolean; detail: string }

const PRIORITIES: Record<Priority, string> = { low: "Low", normal: "Normal", high: "High", critical: "Critical" }
const NONE = "none"

const keyOf = (kind: "user" | "agent", id: number | null | undefined) => (id == null ? NONE : `${kind}:${id}`)
const dayOf = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "")

/// A person/agent picker: avatar, name and what they're doing, or nobody.
function WhoSelect({ id, value, onChange, who, noneLabel, label }: { id: string; value: string; onChange: (v: string) => void; who: Who[]; noneLabel: string; label: string }) {
  const items = { [NONE]: noneLabel, ...Object.fromEntries(who.map((w) => [w.key, w.name])) }
  return (
    <Select items={items} value={value} onValueChange={(v) => onChange((v as string) ?? NONE)}>
      <SelectTrigger id={id} className="h-9 w-full" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>{noneLabel}</SelectItem>
        {who.map((w) => (
          <SelectItem key={w.key} value={w.key}>
            <ActorAvatar model={w.model} name={w.name} status={w.kind === "agent" ? (w.online ? "running" : "offline") : null} size="xs" />
            <span className="truncate">{w.name}</span>
            <span className="ml-auto truncate pl-2 text-xs text-muted-foreground">{w.detail}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function Optional({ children }: { children: ReactNode }) {
  return (
    <>
      {children} <span className="font-normal text-muted-foreground">Optional</span>
    </>
  )
}

export function TaskNewForm({
  status: initialStatus,
  column = null,
  task,
  onCreated,
  onCancel,
}: {
  status: TaskStatus
  column?: string | null
  /// Edit this task instead of creating one.
  task?: TaskflowTask
  onCreated: (id: string) => void
  onCancel: () => void
}) {
  const { live, currentUser, task: tv, projectTasks } = useWorkspace()
  const now = useLivenessNow()
  const editing = !!task
  const [seed] = useState(() => (editing ? null : takeTaskSeed()))

  const [status, setStatus] = useState<TaskStatus>(task?.status ?? initialStatus)
  const [assignee, setAssignee] = useState<string>(task ? (task.assigned_agent_id != null ? keyOf("agent", task.assigned_agent_id) : keyOf("user", task.assigned_user)) : NONE)
  const [operator, setOperator] = useState<string>(task ? (task.operator_agent_id != null ? keyOf("agent", task.operator_agent_id) : keyOf("user", task.operator_user)) : NONE)
  const [priority, setPriority] = useState<Priority>((task?.priority as Priority | undefined) ?? "normal")
  const [reviewers, setReviewers] = useState<string[]>([])
  // null = "the project's default", so a workspace that loads after the first
  // render still pre-selects its repo.
  const [repoChoice, setRepo] = useState<string | null>(task ? (task.github_repo ?? NONE) : null)
  const repo = repoChoice ?? live?.project.github_repo ?? NONE
  const [files, setFiles] = useState<File[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [titleError, setTitleError] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(!!(task?.notes_markdown || task?.review_gate))
  const fileInput = useRef<HTMLInputElement>(null)

  const people: Who[] = useMemo(() => {
    const me = currentUser?.id
    return (live?.members ?? [])
      .filter((m) => m.user != null && m.status === "active")
      .map((m) => ({ key: `user:${m.user}`, kind: "user" as const, id: m.user as number, name: m.display_name, model: null, online: false, detail: m.user === me ? "You" : m.role }))
  }, [live?.members, currentUser?.id])

  const agents: Who[] = (live?.agents ?? [])
    .filter((a) => a.status !== "revoked")
    .map((a) => {
      const busy = projectTasks.find((t) => t.status === "in_progress" && live?.tasks.find((r) => String(r.id) === t.id)?.assigned_agent_id === a.id)
      const online = live ? isAgentOnline(a.id, live.agents, live.agentSessions, now) : false
      return {
        key: `agent:${a.id}`,
        kind: "agent" as const,
        id: a.id,
        name: a.display_name,
        model: guessModel(a.runtime) ?? guessModel(a.display_name),
        online,
        detail: busy ? `Busy on #${busy.id}` : online ? "Online, free" : "Offline",
      }
    })
    .sort((x, y) => Number(y.online) - Number(x.online))

  const everyone = [...agents, ...people]
  const byKey = (k: string) => everyone.find((w) => w.key === k)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const title = String(f.get("title") ?? "").trim()
    if (!title) {
      setTitleError("Give the task a title.")
      return
    }
    const due = String(f.get("due") ?? "")
    const estimate = Number(f.get("estimate") ?? "")
    const who = byKey(assignee)
    const op = byKey(operator)
    const fields = {
      title,
      description_markdown: String(f.get("description") ?? "").trim(),
      notes_markdown: String(f.get("notes") ?? "").trim() || null,
      review_gate: String(f.get("gate") ?? "").trim() || null,
      status,
      priority: toLivePriority(priority),
      assigned_user: who?.kind === "user" ? who.id : null,
      assigned_agent_id: who?.kind === "agent" ? who.id : null,
      assignee_label: who?.name ?? null,
      operator_user: op?.kind === "user" ? op.id : null,
      operator_agent_id: op?.kind === "agent" ? op.id : null,
      estimate_minutes: Number.isFinite(estimate) && estimate > 0 ? Math.round(estimate) : null,
      due_at: due ? new Date(`${due}T23:59:59`).toISOString() : null,
      github_repo: repo === NONE ? null : repo,
    }
    setTitleError(null)
    setPending(true)
    setError(null)
    try {
      let id: string
      if (task) {
        id = String(task.id)
        await tv.patch(id, fields)
      } else {
        id = (await tv.create({ ...fields, ...(column ? { status_column: column } : {}), sort_order: projectTasks.length })).id
      }
      // Follow-ups on a task that now exists: a failure says so, never "not saved".
      const problems: string[] = []
      if (files.length) await tv.upload(id, files).catch(() => problems.push("the files"))
      for (const k of reviewers) {
        const r = byKey(k)
        if (r) await requestReview(Number(id), { kind: r.kind, id: r.id }).catch(() => problems.push(`the review request for ${r.name}`))
      }
      const verb = task ? "saved" : "created"
      if (problems.length) toast.warning(`Task #${id} ${verb}, but ${problems.join(" and ")} didn't go through`, { description: "Try again from the task page." })
      else toast.success(`Task #${id} ${verb}`)
      onCreated(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : task ? "Couldn't save the task." : "Couldn't create the task.")
    } finally {
      setPending(false)
    }
  }

  const reviewerOptions = everyone.filter((w) => w.key !== assignee && !reviewers.includes(w.key))

  return (
    <div className="@container">
      <form className="mx-auto grid max-w-5xl grid-cols-1 gap-6 @3xl:grid-cols-[minmax(0,1fr)_18rem]" onSubmit={submit} noValidate aria-label={editing ? `Edit task #${task?.id}` : "New task"}>
        <div className="min-w-0 space-y-6">
          {error ? (
            <Alert variant="destructive" className="rounded-xl">
              <TriangleAlertIcon />
              <AlertDescription className="text-foreground">{error}</AlertDescription>
            </Alert>
          ) : null}
          <FieldGroup className="gap-6">
            <Field data-invalid={titleError ? true : undefined}>
              <FieldLabel htmlFor="t-title">Title</FieldLabel>
              <Input id="t-title" name="title" defaultValue={task?.title ?? seed?.title ?? ""} autoComplete="off" autoFocus className="h-10 text-base" aria-invalid={!!titleError} />
              {titleError ? <FieldError>{titleError}</FieldError> : null}
            </Field>
            <Field>
              <FieldLabel htmlFor="t-desc">Description</FieldLabel>
              <Textarea id="t-desc" name="description" rows={7} className="max-h-[45vh]" defaultValue={task?.description_markdown ?? seed?.description ?? ""} placeholder="What should be true when this is done? Markdown works." />
              <FieldDescription>Tip: say &ldquo;done when&rdquo; so the reviewer knows what to check.</FieldDescription>
            </Field>

            <Collapsible open={moreOpen} onOpenChange={setMoreOpen} className="rounded-xl border border-border">
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium">
                Notes and review gate
                <span className="font-normal text-muted-foreground">Optional</span>
                <ChevronDownIcon className={cn("ml-auto size-4 text-muted-foreground transition-transform", moreOpen && "rotate-180")} />
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-5 border-t border-border px-4 py-4">
                <Field>
                  <FieldLabel htmlFor="t-notes">Notes</FieldLabel>
                  <Textarea id="t-notes" name="notes" rows={4} defaultValue={task?.notes_markdown ?? ""} placeholder={"- Implementation detail\n- Link to a related decision\n- Follow-up to verify"} />
                  <FieldDescription>Working notes for whoever picks it up. Markdown works.</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="t-gate">Review gate</FieldLabel>
                  <Input id="t-gate" name="gate" defaultValue={task?.review_gate ?? ""} placeholder="What must be approved before this can ship?" />
                  <FieldDescription>Shown on the card; the task can&apos;t be marked done until it&apos;s met.</FieldDescription>
                </Field>
              </CollapsibleContent>
            </Collapsible>

            <Field>
              <FieldLabel>{editing ? "Add attachments" : "Attachments"}</FieldLabel>
              <div
                className="flex flex-col items-center gap-1 rounded-lg border border-dashed border-border p-5 text-center text-sm"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault()
                  setFiles((cur) => [...cur, ...Array.from(e.dataTransfer.files)])
                }}
              >
                <PaperclipIcon className="size-4 text-muted-foreground" aria-hidden />
                <span>
                  Drop files here, or{" "}
                  <button type="button" className="font-medium underline underline-offset-2" onClick={() => fileInput.current?.click()}>
                    browse
                  </button>
                </span>
                <span className="text-xs text-muted-foreground">Up to 25 MB each. Agents download them with download_attachment.</span>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  className="sr-only"
                  aria-label="Attach files"
                  onChange={(e) => {
                    setFiles((cur) => [...cur, ...Array.from(e.target.files ?? [])])
                    e.target.value = ""
                  }}
                />
              </div>
              {files.length ? (
                <ul className="mt-2 space-y-1 text-sm">
                  {files.map((file, i) => (
                    <li key={`${file.name}-${i}`} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      <span className="text-xs text-muted-foreground">{Math.max(1, Math.round(file.size / 1024))} KB</span>
                      <button type="button" aria-label={`Remove ${file.name}`} className="rounded p-0.5 text-muted-foreground hover:text-foreground" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}>
                        <XIcon className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </Field>
          </FieldGroup>
        </div>

        <aside className="min-w-0 space-y-5">
          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="t-status">Status</FieldLabel>
              <Select items={Object.fromEntries(STATUS_ORDER.map((s) => [s, STATUS_LABEL[s]]))} value={status} onValueChange={(v) => setStatus((v as TaskStatus) ?? status)}>
                <SelectTrigger id="t-status" className="h-9 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_ORDER.map((s) => (
                    <SelectItem key={s} value={s}>
                      {STATUS_LABEL[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="t-pri">Priority</FieldLabel>
              <Select items={PRIORITIES} value={priority} onValueChange={(v) => setPriority((v ?? "normal") as Priority)}>
                <SelectTrigger id="t-pri" className="h-9 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(PRIORITIES) as Priority[]).map((p) => (
                    <SelectItem key={p} value={p}>
                      {PRIORITIES[p]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="t-assignee">Assignee</FieldLabel>
            <WhoSelect id="t-assignee" label="Assignee" value={assignee} onChange={setAssignee} who={everyone} noneLabel="Unassigned (any agent can claim it)" />
          </Field>
          <Field>
            <FieldLabel htmlFor="t-operator">
              <Optional>Operator</Optional>
            </FieldLabel>
            <WhoSelect id="t-operator" label="Operator" value={operator} onChange={setOperator} who={everyone} noneLabel="No operator" />
            <FieldDescription>Who oversees it: answers questions and signs it off.</FieldDescription>
          </Field>
          {!editing ? (
            <FieldSet>
              <FieldLegend variant="label">
                <Optional>Reviewers</Optional>
              </FieldLegend>
              {reviewers.length ? (
                <ul className="space-y-1.5">
                  {reviewers.map((k) => {
                    const r = byKey(k)
                    if (!r) return null
                    return (
                      <li key={k} className="flex items-center gap-2 text-sm">
                        <ActorAvatar model={r.model} name={r.name} size="sm" />
                        <span className="min-w-0 flex-1 truncate">{r.name}</span>
                        <button type="button" aria-label={`Remove ${r.name}`} className="rounded p-0.5 text-muted-foreground hover:text-foreground" onClick={() => setReviewers((cur) => cur.filter((x) => x !== k))}>
                          <XIcon className="size-3.5" />
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
              {reviewerOptions.length ? (
                <Select value={null} onValueChange={(v) => v && setReviewers((cur) => [...cur, v as string])}>
                  <SelectTrigger className="h-9 w-full" aria-label="Add a reviewer">
                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <PlusIcon className="size-4" />
                      Add a reviewer
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    {reviewerOptions.map((w) => (
                      <SelectItem key={w.key} value={w.key}>
                        {w.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              <FieldDescription>Each reviewer is asked to review and answers with their own verdict.</FieldDescription>
            </FieldSet>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="t-due">
                <Optional>Due</Optional>
              </FieldLabel>
              <DatePicker id="t-due" name="due" className="h-9" defaultValue={dayOf(task?.due_at)} placeholder="No due date" />
            </Field>
            <Field>
              <FieldLabel htmlFor="t-est">
                <Optional>Estimate</Optional>
              </FieldLabel>
              <div className="relative">
                <Input id="t-est" name="estimate" type="number" min={1} step={5} inputMode="numeric" className="h-9 pr-10" defaultValue={task?.estimate_minutes ?? ""} placeholder="90" />
                <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-xs text-muted-foreground">min</span>
              </div>
            </Field>
          </div>
          {live?.project.github_repo || task?.github_repo ? (
            <Field>
              <FieldLabel htmlFor="t-repo">Repo</FieldLabel>
              <Select
                items={{ [NONE]: "No repo", ...(live?.project.github_repo ? { [live.project.github_repo]: live.project.github_repo } : {}), ...(task?.github_repo ? { [task.github_repo]: task.github_repo } : {}) }}
                value={repo}
                onValueChange={(v) => setRepo((v as string) ?? NONE)}
              >
                <SelectTrigger id="t-repo" className="h-9 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([live?.project.github_repo, task?.github_repo].filter((r): r is string => !!r))].map((r) => (
                    <SelectItem key={r} value={r}>
                      {r}
                    </SelectItem>
                  ))}
                  <SelectItem value={NONE}>No repo</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          <div className="flex flex-col gap-2 border-t border-border pt-4">
            <Button type="submit" disabled={pending}>
              {pending ? <Spinner /> : null}
              {pending ? (editing ? "Saving…" : "Creating…") : editing ? "Save changes" : "Create task"}
            </Button>
            <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
              Cancel
            </Button>
          </div>
        </aside>
      </form>
    </div>
  )
}
