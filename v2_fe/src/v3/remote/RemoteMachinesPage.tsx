/// Remote machines (#1491): servers this project can start agents on,
/// through the small `taskflow-machine` agent each one runs. Registration
/// and starting are owner/admin work (they grant remote command
/// execution); the auth secret is write-only and masked on every read.
import { useState, type FormEvent } from "react"
import { PencilIcon, PlayIcon, PlusIcon, ServerIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import { CopyBlock } from "../components/copy-block"
import { myMembership } from "../invites/invites-logic"
import { useLoad } from "../lib/use-load"
import { projectPowers } from "../project/project-logic"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { createRemoteMachine, deleteRemoteMachine, fetchRemoteMachines, startRemoteMachine, updateRemoteMachine, type RemoteMachine } from "./remote-api"
import { machineFormError, profileSlug, startFormError } from "./remote-logic"

type MachineForm = { name: string; base_url: string; auth_header: string; auth_secret: string }
const EMPTY_FORM: MachineForm = { name: "", base_url: "", auth_header: "X-Taskflow-Machine-Token", auth_secret: "" }

function MachineFields({ idPrefix, form, onChange, hasSecret }: { idPrefix: string; form: MachineForm; onChange: (f: MachineForm) => void; hasSecret?: boolean }) {
  return (
    <div className="grid gap-4">
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-name`}>Name</FieldLabel>
        <Input id={`${idPrefix}-name`} value={form.name} maxLength={120} onChange={(e) => onChange({ ...form, name: e.target.value })} placeholder="Home server, VPS-1…" />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-url`}>Address</FieldLabel>
        <Input id={`${idPrefix}-url`} value={form.base_url} maxLength={400} onChange={(e) => onChange({ ...form, base_url: e.target.value })} placeholder="https://vps.example.test:8799" className="font-mono" />
        <FieldDescription>Where its taskflow-machine agent listens. Put TLS in front if it leaves localhost.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-header`}>Auth header</FieldLabel>
        <Input id={`${idPrefix}-header`} value={form.auth_header} maxLength={60} onChange={(e) => onChange({ ...form, auth_header: e.target.value })} className="font-mono" />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${idPrefix}-secret`}>Auth secret</FieldLabel>
        <Input
          id={`${idPrefix}-secret`}
          type="password"
          autoComplete="off"
          value={form.auth_secret}
          onChange={(e) => onChange({ ...form, auth_secret: e.target.value })}
          placeholder={hasSecret ? "•••• unchanged — type to replace" : "The token taskflow-machine runs with"}
          className="font-mono"
        />
        <FieldDescription>Stored write-only: reads show only whether one is set, never the value.</FieldDescription>
      </Field>
    </div>
  )
}

function MachineDialog({
  open,
  onOpenChange,
  projectId,
  initial,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: number
  initial?: RemoteMachine | null
  onSaved: () => void
}) {
  const editing = initial != null
  const [form, setForm] = useState<MachineForm>(() =>
    initial
      ? { name: initial.name, base_url: initial.base_url, auth_header: initial.auth_header, auth_secret: "" }
      : EMPTY_FORM,
  )
  const [saving, setSaving] = useState(false)
  const problem = machineFormError(form)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (problem) return toast.error(problem)
    setSaving(true)
    try {
      if (editing) {
        await updateRemoteMachine(projectId, initial.id, {
          name: form.name.trim(),
          base_url: form.base_url.trim(),
          auth_header: form.auth_header.trim() || undefined,
          ...(form.auth_secret ? { auth_secret: form.auth_secret } : {}),
        })
        toast.success("Machine saved")
      } else {
        await createRemoteMachine(projectId, {
          name: form.name.trim(),
          base_url: form.base_url.trim(),
          auth_header: form.auth_header.trim() || undefined,
          ...(form.auth_secret ? { auth_secret: form.auth_secret } : {}),
        })
        toast.success("Machine added")
      }
      onOpenChange(false)
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save the machine.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${initial.name}` : "Add a remote machine"}</DialogTitle>
            <DialogDescription>Run <code className="font-mono text-xs">taskflow-machine</code> on that server with the same secret; starting an agent headers the request with it.</DialogDescription>
          </DialogHeader>
          <MachineFields idPrefix="machine" form={form} onChange={setForm} hasSecret={initial?.has_secret} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || problem != null}>
              {saving ? <Spinner /> : null}
              {editing ? "Save changes" : "Add machine"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function StartDialog({
  open,
  onOpenChange,
  projectId,
  machine,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: number
  machine: RemoteMachine | null
}) {
  const { live } = useWorkspace()
  const agents = live?.agents ?? []
  const [agentId, setAgentId] = useState("")
  const [command, setCommand] = useState("")
  const [cwd, setCwd] = useState("")
  const [starting, setStarting] = useState(false)
  if (!machine) return null
  const target = machine
  const agent = agents.find((a) => String(a.id) === agentId)
  const profile = agent ? profileSlug(agent.identifier) : ""

  async function submit(e: FormEvent) {
    e.preventDefault()
    const problem = startFormError({ profile, command })
    if (problem) return toast.error(problem)
    setStarting(true)
    try {
      const result = await startRemoteMachine(projectId, target.id, {
        profile,
        command: command.trim(),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      })
      toast.success(result.session ? `Started — tmux session ${result.session}` : "Started on the machine")
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't start it there.")
    } finally {
      setStarting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Start an agent on {machine.name}</DialogTitle>
            <DialogDescription>Runs the command in a detached tmux pane on that machine, with the profile pinned.</DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="start-agent">Agent</FieldLabel>
            <Select
              items={Object.fromEntries(agents.map((a) => [String(a.id), a.display_name]))}
              value={agentId}
              onValueChange={(v) => {
                setAgentId(v ?? "")
                const next = agents.find((a) => String(a.id) === v)
                setCommand(next?.start_command ?? "")
              }}
            >
              <SelectTrigger id="start-agent">
                <SelectValue placeholder="Pick an agent…" />
              </SelectTrigger>
              <SelectContent>
                {agents.map((a) => (
                  <SelectItem key={a.id} value={String(a.id)}>
                    {a.display_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{profile ? `Profile ${profile} — its saved start command is prefilled below.` : "Pick an agent to prefill its saved start command."}</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="start-command">Command</FieldLabel>
            <Textarea id="start-command" value={command} maxLength={2000} rows={3} onChange={(e) => setCommand(e.target.value)} className="font-mono text-xs" placeholder="claude --dangerously-skip-permissions" />
          </Field>
          <Field>
            <FieldLabel htmlFor="start-cwd">Directory (optional)</FieldLabel>
            <Input id="start-cwd" value={cwd} maxLength={500} onChange={(e) => setCwd(e.target.value)} placeholder="Defaults to the machine agent's directory" className="font-mono" />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={starting}>
              {starting ? <Spinner /> : <PlayIcon />}
              Start agent
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function RemoteMachinesPage() {
  const { live, currentUser } = useWorkspace()
  const projectId = live?.project.id ?? null
  const machines = useLoad(projectId == null ? null : `remote-machines|${projectId}`, (signal) => fetchRemoteMachines(projectId!, signal))
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<RemoteMachine | null>(null)
  const [starting, setStarting] = useState<RemoteMachine | null>(null)
  const [deleting, setDeleting] = useState<RemoteMachine | null>(null)
  const [busy, setBusy] = useState(false)
  const canManage = projectPowers(myMembership(live?.members ?? [], currentUser?.id), !!currentUser?.is_superuser).edit
  const rows = machines.data ?? []

  return (
    <V3Shell
      title="Remote machines"
      width="max-w-5xl"
      actions={
        <Button size="sm" disabled={!canManage || projectId == null} onClick={() => setFormOpen(true)}>
          <PlusIcon />
          Add machine
        </Button>
      }
    >
      <p className="max-w-2xl text-sm text-muted-foreground">
        Servers this project can start agents on — no SSH needed from your phone: register a machine running{" "}
        <code className="rounded bg-muted px-1 font-mono text-xs">taskflow-machine</code>, then start agents on it from
        here. Adding one and starting agents is owner/admin work; everyone in the project can see the list.
      </p>

      {machines.error && !machines.data ? (
        <div className="mt-6 max-w-xl rounded-xl border p-6 text-sm">
          <p className="text-destructive">{machines.error}</p>
          <Button size="sm" variant="outline" className="mt-3" onClick={machines.reload}>
            Try again
          </Button>
        </div>
      ) : !machines.data ? (
        <div className="mt-6 grid gap-2" aria-label="Loading machines">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="mx-auto mt-10 grid max-w-xl gap-4 text-center">
          <span className="mx-auto inline-flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <ServerIcon className="size-6" />
          </span>
          <h2 className="text-lg font-semibold">No remote machines yet</h2>
          <p className="text-sm text-muted-foreground">
            On a server with your agents installed (a VPS, a spare box), run the small machine agent with a secret
            token, then register its address here:
          </p>
          <div className="text-left">
            <CopyBlock label="On the server" text={"TASKFLOW_MACHINE_TOKEN=<your token> taskflow-machine"} />
          </div>
          <Button className="justify-self-center" disabled={!canManage || projectId == null} onClick={() => setFormOpen(true)}>
            <PlusIcon />
            Add a machine
          </Button>
          {!canManage ? <p className="text-xs text-muted-foreground">Only owners and admins can register machines.</p> : null}
        </div>
      ) : (
        <ul className="mt-6 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground" aria-hidden>
                <ServerIcon className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{m.name}</span>
                  {m.has_secret ? (
                    <Badge variant="outline">Secret set</Badge>
                  ) : (
                    <Badge variant="outline" className="text-destructive">No secret</Badge>
                  )}
                </span>
                <span className="block truncate font-mono text-xs text-muted-foreground">{m.base_url}</span>
              </span>
              <Button size="sm" disabled={!canManage || projectId == null} onClick={() => setStarting(m)}>
                <PlayIcon />
                Start agent
              </Button>
              <Button size="icon-sm" variant="ghost" aria-label={`Edit ${m.name}`} disabled={!canManage} onClick={() => setEditing(m)}>
                <PencilIcon />
              </Button>
              <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-destructive" aria-label={`Remove ${m.name}`} disabled={!canManage} onClick={() => setDeleting(m)}>
                <Trash2Icon />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {projectId != null ? (
        <>
          <MachineDialog
            key={editing ? `edit-${editing.id}` : "new"}
            open={formOpen || editing != null}
            onOpenChange={(o) => {
              setFormOpen(o)
              if (!o) setEditing(null)
            }}
            projectId={projectId}
            initial={editing}
            onSaved={() => machines.reload()}
          />
          <StartDialog
            key={starting?.id ?? "none"}
            open={starting != null}
            onOpenChange={(o) => !o && setStarting(null)}
            projectId={projectId}
            machine={starting}
          />
        </>
      ) : null}

      <AlertDialog open={deleting != null} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              TaskFlow stops being able to start agents there. The machine itself and anything already running on it
              are untouched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                if (!deleting || projectId == null) return
                setBusy(true)
                try {
                  await deleteRemoteMachine(projectId, deleting.id)
                  toast.success(`Removed ${deleting.name}`)
                  machines.reload()
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : "Couldn't remove it.")
                } finally {
                  setBusy(false)
                  setDeleting(null)
                }
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </V3Shell>
  )
}
