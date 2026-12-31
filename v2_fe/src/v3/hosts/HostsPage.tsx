/// Host Wake Runners & Security page (#TSK1645).
/// Manages scoped wake-only keys, named allowances, manual wake triggers,
/// and the append-only wake audit log.
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import {
  BanIcon,
  CheckCircle2Icon,
  CopyIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { API_BASE_URL } from "@/lib/auth-api"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import {
  createHostRunner,
  listHostRunners,
  lockAllHostRunners,
  queueHostWake,
  revokeHostRunner,
  updateHostRunner,
  type HostRunner,
  type HostWakeEvent,
  type HostWakeStatus,
} from "./hosts-api"

function parseCsv(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function statusBadge(status: HostWakeStatus) {
  switch (status) {
    case "delivered":
      return (
        <Badge variant="outline" className="border-emerald-500/60 text-emerald-600 dark:text-emerald-400">
          delivered
        </Badge>
      )
    case "dispatched":
      return (
        <Badge variant="outline" className="border-sky-500/60 text-sky-600 dark:text-sky-400">
          dispatched
        </Badge>
      )
    case "pending":
      return (
        <Badge variant="outline" className="border-amber-500/60 text-amber-600 dark:text-amber-400">
          pending
        </Badge>
      )
    case "rejected":
    case "failed":
      return <Badge variant="destructive">{status}</Badge>
  }
}

export function HostsPage() {
  const { activeProject } = useWorkspace()
  const projectId = activeProject?.id ? Number(activeProject.id) : null

  const [runners, setRunners] = useState<HostRunner[]>([])
  const [events, setEvents] = useState<HostWakeEvent[]>([])
  const [loading, setLoading] = useState(false)

  // One-time key reveal after creation
  const [newKeyBanner, setNewKeyBanner] = useState<{ name: string; key: string } | null>(null)

  // Create / Edit runner dialog
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<HostRunner | null>(null)
  const [name, setName] = useState("")
  const [profilesText, setProfilesText] = useState("main, reviewer, cipher")
  const [actionsText, setActionsText] = useState("wake_profile")
  const [saving, setSaving] = useState(false)

  // Wake dialog
  const [wakeTarget, setWakeTarget] = useState<HostRunner | null>(null)
  const [wakeAction, setWakeAction] = useState("")
  const [wakeProfile, setWakeProfile] = useState("")
  const [wakeNote, setWakeNote] = useState("")
  const [wakeEventId, setWakeEventId] = useState("")
  const [waking, setWaking] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    try {
      const res = await listHostRunners(projectId)
      setRunners(res.runners)
      setEvents(res.recent_events)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load host runners")
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  function openCreate() {
    setEditing(null)
    setName("")
    setProfilesText("main, reviewer, cipher")
    setActionsText("wake_profile")
    setCreateOpen(true)
  }

  function openEdit(r: HostRunner) {
    setEditing(r)
    setName(r.name)
    setProfilesText(r.allowed_profiles.join(", "))
    setActionsText(r.allowed_actions.join(", "))
    setCreateOpen(true)
  }

  function openWake(r: HostRunner) {
    setWakeTarget(r)
    setWakeAction(r.allowed_actions[0] ?? "wake_profile")
    setWakeProfile(r.allowed_profiles[0] ?? "")
    setWakeNote("")
    setWakeEventId("")
  }

  async function handleSaveRunner() {
    if (!projectId || !name.trim()) return
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        allowed_profiles: parseCsv(profilesText),
        allowed_actions: parseCsv(actionsText),
      }
      if (editing) {
        await updateHostRunner(projectId, editing.id, payload)
        toast.success("Runner allowances updated")
      } else {
        const res = await createHostRunner(projectId, payload)
        setNewKeyBanner({ name: res.runner.name, key: res.key })
        toast.success("Host runner created — copy the key now")
      }
      setCreateOpen(false)
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to save runner")
    } finally {
      setSaving(false)
    }
  }

  async function handleRevoke(r: HostRunner) {
    if (!projectId) return
    try {
      await revokeHostRunner(projectId, r.id)
      toast.success(`Revoked ${r.name}`)
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to revoke runner")
    }
  }

  async function handleLockAll() {
    if (!projectId) return
    try {
      const res = await lockAllHostRunners(projectId)
      toast.success(`Locked ${res.locked_count} active runner(s)`)
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to lock runners")
    }
  }

  async function handleWake() {
    if (!projectId || !wakeTarget || !wakeAction.trim()) return
    setWaking(true)
    try {
      const res = await queueHostWake(projectId, wakeTarget.id, {
        event_id: wakeEventId.trim() || undefined,
        action: wakeAction.trim(),
        target_profile: wakeProfile.trim() || undefined,
        note: wakeNote.trim(),
      })
      toast.success(res.deduped ? "Duplicate event_id deduped" : "Wake event queued")
      setWakeTarget(null)
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to queue wake")
    } finally {
      setWaking(false)
    }
  }

  function copy(text: string, label: string) {
    void navigator.clipboard.writeText(text)
    toast.success(`${label} copied`)
  }

  const runnerNames = new Map(runners.map((r) => [r.id, r.name]))

  return (
    <V3Shell title="Host Runners">
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ServerIcon className="h-5 w-5 text-muted-foreground" />
            <h1 className="text-lg font-semibold">Host Wake Runners &amp; Security</h1>
            <Badge variant="secondary">{runners.length}</Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCwIcon className="mr-1.5 h-3.5 w-3.5" /> Refresh
            </Button>
            {runners.some((r) => !r.revoked) && (
              <Button variant="destructive" size="sm" onClick={() => void handleLockAll()}>
                <BanIcon className="mr-1.5 h-3.5 w-3.5" /> Lock all
              </Button>
            )}
            <Button size="sm" onClick={openCreate} disabled={!projectId}>
              <PlusIcon className="mr-1.5 h-4 w-4" /> Add runner
            </Button>
          </div>
        </div>

        {/* One-time key reveal banner */}
        {newKeyBanner && (
          <div className="rounded-lg border border-amber-500/60 bg-amber-500/10 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <KeyRoundIcon className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                <span>
                  Scoped wake-only key for <strong>{newKeyBanner.name}</strong> (shown once)
                </span>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setNewKeyBanner(null)}>
                Dismiss
              </Button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="break-all rounded bg-background px-2.5 py-1.5 text-xs">
                {newKeyBanner.key}
              </code>
              <Button size="sm" variant="outline" onClick={() => copy(newKeyBanner.key, "Key")}>
                <CopyIcon className="mr-1.5 h-3.5 w-3.5" /> Copy key
              </Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Poll pending events from the remote host:{" "}
              <code className="rounded bg-background px-1.5 py-0.5">
                curl -H "Authorization: Host {newKeyBanner.key}" {API_BASE_URL}/api/taskflow/host-runner/pending
              </code>
            </p>
          </div>
        )}

        {/* Runners grid */}
        {loading && runners.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">Loading runners…</p>
        ) : runners.length === 0 ? (
          <div className="rounded-lg border border-dashed bg-card p-10 text-center">
            <ShieldCheckIcon className="mx-auto mb-2 h-8 w-8 text-muted-foreground" />
            <p className="font-medium">No host runners registered yet</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Create a scoped wake-only key with named profiles and actions — never arbitrary shell.
            </p>
            <Button className="mt-4" size="sm" onClick={openCreate}>
              <PlusIcon className="mr-1.5 h-4 w-4" /> Register first runner
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {runners.map((r) => (
              <div key={r.id} className="flex flex-col gap-3 rounded-lg border bg-card p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="font-semibold">{r.name}</h2>
                      {r.revoked ? (
                        <Badge variant="destructive">Revoked</Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="gap-1 border-emerald-500/60 text-emerald-600 dark:text-emerald-400"
                        >
                          <CheckCircle2Icon className="h-3 w-3" /> Active
                        </Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Key prefix: <code>{r.key_prefix}…</code> · Last seen:{" "}
                      {r.last_seen_at ? new Date(r.last_seen_at).toLocaleString() : "never"}
                    </p>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 text-xs">
                  <div>
                    <span className="font-medium text-muted-foreground">Allowed actions: </span>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {r.allowed_actions.length === 0 ? (
                        <span className="text-muted-foreground">none</span>
                      ) : (
                        r.allowed_actions.map((a) => (
                          <Badge key={a} variant="secondary">
                            {a}
                          </Badge>
                        ))
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="font-medium text-muted-foreground">Allowed profiles: </span>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {r.allowed_profiles.length === 0 ? (
                        <span className="text-muted-foreground">any / unspecified</span>
                      ) : (
                        r.allowed_profiles.map((p) => (
                          <Badge key={p} variant="outline">
                            {p}
                          </Badge>
                        ))
                      )}
                    </div>
                  </div>
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-2 border-t pt-3">
                  <Button
                    size="sm"
                    onClick={() => openWake(r)}
                    disabled={r.revoked || r.allowed_actions.length === 0}
                  >
                    <ZapIcon className="mr-1.5 h-3.5 w-3.5" /> Wake
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => openEdit(r)}>
                    <PencilIcon className="mr-1.5 h-3.5 w-3.5" /> Allowances
                  </Button>
                  {!r.revoked && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto text-destructive"
                      onClick={() => void handleRevoke(r)}
                    >
                      <BanIcon className="mr-1 h-3.5 w-3.5" /> Revoke
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Append-only audit log */}
        <div className="rounded-lg border bg-card">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <h2 className="text-sm font-semibold">Wake Audit Log ({events.length})</h2>
          </div>
          {events.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              No wake events recorded yet.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Runner</th>
                    <th className="px-4 py-2 font-medium">Action</th>
                    <th className="px-4 py-2 font-medium">Profile</th>
                    <th className="px-4 py-2 font-medium">Event ID</th>
                    <th className="px-4 py-2 font-medium">Receipt / Note</th>
                    <th className="px-4 py-2 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {events.map((ev) => (
                    <tr key={ev.id} className="hover:bg-muted/30">
                      <td className="px-4 py-2">{statusBadge(ev.status)}</td>
                      <td className="px-4 py-2 font-medium">
                        {runnerNames.get(ev.runner_id) ?? `#${ev.runner_id}`}
                      </td>
                      <td className="px-4 py-2">
                        <code>{ev.action}</code>
                      </td>
                      <td className="px-4 py-2">{ev.target_profile ?? "—"}</td>
                      <td className="px-4 py-2 font-mono text-[11px]">{ev.event_id}</td>
                      <td className="max-w-xs truncate px-4 py-2 text-muted-foreground">
                        {ev.receipt_note || ev.note || "—"}
                      </td>
                      <td className="px-4 py-2 text-muted-foreground">
                        {ev.created_at ? new Date(ev.created_at).toLocaleString() : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Create / Edit Runner Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit runner allowances" : "Add host runner"}</DialogTitle>
            <DialogDescription>
              Runners can only execute named actions and wake allowed profiles. Agent-authored
              events can never pass free-form shell commands.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>Name</Label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. prod-eu-1"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Allowed actions (comma-separated)</Label>
              <Input
                value={actionsText}
                onChange={(e) => setActionsText(e.target.value)}
                placeholder="wake_profile, run_health_check"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Allowed profiles (comma-separated)</Label>
              <Input
                value={profilesText}
                onChange={(e) => setProfilesText(e.target.value)}
                placeholder="main, reviewer, cipher"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void handleSaveRunner()} disabled={saving || !name.trim()}>
              {saving ? "Saving…" : editing ? "Save changes" : "Create runner"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Queue Wake Dialog */}
      <Dialog open={Boolean(wakeTarget)} onOpenChange={(o) => !o && setWakeTarget(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Queue wake event on {wakeTarget?.name}</DialogTitle>
            <DialogDescription>
              Must match this runner&apos;s named allowances. Duplicate event IDs are safely
              deduplicated.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>Action</Label>
              <Input
                value={wakeAction}
                onChange={(e) => setWakeAction(e.target.value)}
                placeholder="wake_profile"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Target profile (optional)</Label>
              <Input
                value={wakeProfile}
                onChange={(e) => setWakeProfile(e.target.value)}
                placeholder="reviewer"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Idempotency event_id (optional)</Label>
              <Input
                value={wakeEventId}
                onChange={(e) => setWakeEventId(e.target.value)}
                placeholder="Auto-generated if left blank"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Note</Label>
              <Textarea
                rows={3}
                value={wakeNote}
                onChange={(e) => setWakeNote(e.target.value)}
                placeholder="Context for the woken session…"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWakeTarget(null)}>
              Cancel
            </Button>
            <Button onClick={() => void handleWake()} disabled={waking || !wakeAction.trim()}>
              {waking ? "Queueing…" : "Queue wake"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </V3Shell>
  )
}
