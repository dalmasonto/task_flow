/// One agent (design: agent-claude-main.html, agent-terminal.html): status,
/// the task it's on, its live terminal (with keys you can send), its role
/// instructions, its sessions and keys, and delete.
import { useState } from "react"
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom"
import { CircleDotIcon, KeyRoundIcon, Maximize2Icon, MessageSquareIcon, MoreHorizontalIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { MarkdownRenderer } from "@/components/markdown-renderer"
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
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { agentInstructionsOf, patchAgentInstructions } from "@/lib/agent-instructions"
import { isSessionLive } from "@/lib/live-mappers"
import { deleteAgent, setAgentInstructions } from "@/lib/taskflow-api"

import { cn } from "@/lib/utils"
import { ActorAvatar } from "../components/actor-avatar"
import { StatusChip } from "../components/status-chip"
import { timeAgo } from "../lib/time"
import { V3Shell } from "../shell/V3Shell"
import { Section } from "../tasks/TaskSections"
import { activeKey, mayManageKeys } from "../api-keys/api-keys-logic"
import { AgentKeyRow } from "../api-keys/ApiKeysPage"
import { RotateKeyDialog } from "../api-keys/RotateKeyDialog"
import { EditAgentDialog } from "./EditAgentDialog"
import { myMembership } from "../invites/invites-logic"
import { useWorkspace } from "../workspace"
import { LaunchCommandPanel } from "@/components/launch-command-panel"
import { useLoad } from "../lib/use-load"
import { bucketCostLabel, fetchUsage, tokens, totalTokens } from "../usage/usage-api"
import { useDetail } from "../lib/use-detail"
import { AgentTerminal } from "./AgentTerminal"
import { approvalHeadline, decideApproval, fetchPendingApprovals, type ApprovalRequest } from "./approvals-api"
import { agentRows } from "./agents-logic"
import { useAgentSlices } from "./use-agent-slices"
import { TaskLink } from "../components/task-link"

/// #1497: what the project's agents are waiting on — pending approval
/// requests a human owner/admin can decide. A non-decider's fetch 403s and
/// the section simply doesn't render.
function ApprovalsSection({ projectId }: { projectId: number }) {
  const approvals = useLoad(`approvals|${projectId}`, (s) => fetchPendingApprovals(projectId, s))
  const [busyId, setBusyId] = useState<number | null>(null)
  const now = useLivenessNow()
  if (approvals.error) return null

  const decide = async (r: ApprovalRequest, approve: boolean) => {
    setBusyId(r.id)
    try {
      await decideApproval(projectId, r.id, approve)
      toast.success(approve ? "Approved — the agent can proceed" : "Denied", {
        description: approvalHeadline(r),
      })
      approvals.reload()
    } catch (e) {
      toast.error(approve ? "Couldn't approve the request" : "Couldn't deny the request", {
        description: e instanceof Error ? e.message : undefined,
      })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Section title="Approvals" count={approvals.data?.length ?? 0}>
      {approvals.loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : approvals.data?.length ? (
        <ul className="space-y-3 text-sm">
          {approvals.data.map((r) => (
            <li key={r.id} className="rounded-lg border border-border px-3 py-2">
              <p className="font-medium">{approvalHeadline(r)}</p>
              {r.summary ? <p className="mt-0.5 text-muted-foreground">{r.summary}</p> : null}
              {r.created_at ? <p className="mt-0.5 text-xs text-muted-foreground">Asked {timeAgo(r.created_at, now)}</p> : null}
              <div className="mt-2 flex gap-2">
                <Button size="sm" disabled={busyId !== null} onClick={() => void decide(r, true)}>
                  {busyId === r.id ? <Spinner /> : null}
                  Approve
                </Button>
                <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => void decide(r, false)}>
                  Deny
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No pending requests. Agents ask here before deletes and external posts.</p>
      )}
    </Section>
  )
}

export function AgentPage() {
  useAgentSlices()
  const { id = "" } = useParams()
  const navigate = useNavigate()
  const detail = useDetail()
  const [searchParams, setSearchParams] = useSearchParams()
  const watchedSession = Number(searchParams.get("session")) || null
  const { live, applyLiveUpdate, isSyncing, currentUser } = useWorkspace()
  const [rotateOpen, setRotateOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const now = useLivenessNow()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  // Moving to another agent keeps the page mounted; reset its UI state.
  const [stateFor, setStateFor] = useState(id)
  if (stateFor !== id) {
    setStateFor(id)
    setRotateOpen(false)
    setEditing(false)
    setDraft("")
    setSaving(false)
    setConfirmDelete(false)
  }

  const agentId = Number(id)
  const agent = live?.agents.find((a) => a.id === agentId)
  const row = live ? agentRows(live.agents, live.agentSessions, live.tasks, now).find((r) => r.id === agentId) : undefined
  // #1130: this agent's reported usage over the last 30 days (totals only;
  // the grouped breakdowns live on the Usage page).
  const usage = useLoad(
    agentId && live?.project.id ? `agent-usage|${live.project.id}|${agentId}` : null,
    (s) => fetchUsage(live!.project.id, { agent: agentId, from: new Date(Date.now() - 30 * 86_400_000) }, s),
  )

  if (!agent || !row) {
    return (
      <V3Shell title="Agent">
        {isSyncing || !live ? (
          <Spinner className="mx-auto mt-16" />
        ) : (
          <Empty className="mx-auto mt-16 max-w-md rounded-2xl border border-dashed">
            <EmptyHeader>
              <EmptyTitle>This agent isn't in the project</EmptyTitle>
              <EmptyDescription>It may have been deleted, or it belongs to another project.</EmptyDescription>
            </EmptyHeader>
            <Button variant="outline" render={<Link to="/v3/api-keys" />} nativeButton={false}>
              All agents
            </Button>
          </Empty>
        )}
      </V3Shell>
    )
  }

  const sessions = (live?.agentSessions ?? []).filter((s) => s.agent === agentId).sort((a, b) => (b.last_seen_at ?? "").localeCompare(a.last_seen_at ?? ""))
  const keys = (live?.agentCredentials ?? []).filter((c) => c.agent === agentId)
  // #1127/#1078: owner/admin, the human who linked it, or a superuser may
  // drive it, change its key and edit its details (the server's rule).
  const canDrive = mayManageKeys(agent, myMembership(live?.members ?? [], currentUser?.id), !!currentUser?.is_superuser)
  const instructions = agentInstructionsOf(agent)

  const saveInstructions = async () => {
    setSaving(true)
    try {
      const block = await setAgentInstructions(agentId, draft.trim() || null)
      applyLiveUpdate((w) => ({ ...w, agents: patchAgentInstructions(w.agents, agentId, block) }))
      setEditing(false)
      toast.success("Instructions saved", { description: `${agent.display_name} reads them on its next whoami.` })
    } catch (e) {
      toast.error("Couldn't save the instructions", { description: e instanceof Error ? e.message : undefined })
    } finally {
      setSaving(false)
    }
  }

  return (
    <V3Shell
      title={agent.display_name}
      actions={
        <>
          <Button variant="outline" size="sm" render={<Link to={`/v3/chat?agent=${agentId}`} />} nativeButton={false}>
            <MessageSquareIcon />
            <span className="hidden sm:inline">Message</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More agent actions" />}>
              <MoreHorizontalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canDrive ? (
                <DropdownMenuItem onClick={() => setEditOpen(true)}>
                  <PencilIcon />
                  Edit details
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
                <Trash2Icon />
                Delete agent
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    >
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="min-w-0 space-y-4">
          <div className="flex items-center gap-4">
            <ActorAvatar model={row.model} name={row.name} status={row.state === "live" ? "running" : row.state === "idle" ? "idle" : "offline"} size="xl" />
            <div className="min-w-0">
              <h2 className="truncate text-xl font-semibold tracking-tight">{agent.display_name}</h2>
              <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <StatusChip tone={row.state === "live" ? "running" : row.state === "idle" ? "idle" : "paused"} label={row.state === "live" ? "Working" : row.state === "idle" ? "Online, idle" : "Offline"} />
                {agent.model ? <span className="font-mono text-xs">{agent.model}</span> : agent.runtime ? <span>{agent.runtime}</span> : null}
                <span>{row.lastSeen ? `seen ${timeAgo(row.lastSeen, now)}` : "never connected"}</span>
              </p>
            </div>
          </div>

          {row.task ? (
            <TaskLink task={row.task.id} className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-3 text-sm hover:border-ring">
              <CircleDotIcon className="size-4 shrink-0 text-running" aria-hidden />
              <span className="truncate">
                Working on <span className="font-mono text-xs text-muted-foreground">#{row.task.id}</span> {row.task.title}
              </span>
            </TaskLink>
          ) : null}

          <Section
            title="Terminal"
            action={
              <Button variant="ghost" size="sm" render={<Link to={detail.href({ kind: "terminal", agent: agentId })} />} nativeButton={false}>
                <Maximize2Icon />
                Open in a panel
              </Button>
            }
          >
            <AgentTerminal agentId={agentId} />
          </Section>

          {/* Agent settings: what its key may do (the same switches as Agents & keys). */}
          <Section title="Settings: capabilities">
            <ul className="-mx-4 -my-3">
              <AgentKeyRow
                agent={agent}
                keyRow={activeKey(agent.id, live?.agentCredentials ?? [])}
                canManage={["owner", "admin"].includes(myMembership(live?.members ?? [], currentUser?.id)?.role ?? "")}
                canKeys={canDrive}
                open
                embedded
                onToggle={() => {}}
              />
            </ul>
          </Section>

          <Section
            title="Role instructions"
            action={
              editing ? null : (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Edit instructions"
                  onClick={() => {
                    setDraft(instructions.markdown ?? "")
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
                <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={8} autoFocus className="font-mono text-sm" aria-label="Role instructions (markdown)" />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={saving}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={() => void saveInstructions()} disabled={saving}>
                    {saving ? <Spinner /> : null}
                    Save
                  </Button>
                </div>
              </div>
            ) : instructions.markdown ? (
              <>
                <MarkdownRenderer content={instructions.markdown} className="text-sm" />
                {instructions.updated_at ? <p className="mt-2 text-xs text-muted-foreground">Updated {timeAgo(instructions.updated_at, now)}</p> : null}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">None. The agent follows the project instructions and TaskFlow's defaults.</p>
            )}
          </Section>
        </div>

        <aside className="min-w-0 space-y-4">
          <Section title="Sessions" count={sessions.length}>
            {sessions.length ? (
              <ul className="space-y-2 text-sm">
                {sessions.slice(0, 8).map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      aria-current={watchedSession === s.id || undefined}
                      title="Watch this session's last screen above"
                      onClick={() => {
                        const next = new URLSearchParams(searchParams)
                        if (watchedSession === s.id) next.delete("session")
                        else next.set("session", String(s.id))
                        setSearchParams(next, { replace: true })
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted",
                        watchedSession === s.id && "bg-muted font-medium",
                      )}
                    >
                      <span className={isSessionLive(s, now) ? "size-2 rounded-full bg-running" : "size-2 rounded-full bg-muted-foreground/40"} aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">{s.session_identifier ?? `#${s.id}`}</span>
                      <span className="text-xs text-muted-foreground">{timeAgo(s.last_seen_at, now) ?? "—"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">Never connected.</p>
            )}
          </Section>
          <ApprovalsSection projectId={Number(live!.project.id)} />
          <Section title="Start command">
            {agent.start_command ? (
              <p className="mb-3 text-sm text-muted-foreground">
                Saved — <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">taskflow start</code> runs{" "}
                <code className="font-mono text-xs text-foreground">{agent.start_command}</code> in this repo on any machine.
              </p>
            ) : (
              <p className="mb-3 text-sm text-muted-foreground">No saved start command yet. Pick the options below and they save to the agent, so <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">taskflow start</code> runs the same line anywhere.</p>
            )}
            <LaunchCommandPanel
              agentId={agent.id}
              profile={agent.identifier.split(":").at(-1) || String(agent.id)}
              projectId={agent.project}
              provider={agent.provider}
              cwd={agent.project_root}
              saveStartCommand
            />
          </Section>
          <Section title="Usage" count={usage.data?.total.reports}>
            {usage.data && usage.data.total.reports > 0 ? (
              <>
                <p className="text-sm">
                  <span className="font-medium tabular-nums">{bucketCostLabel(usage.data.total)}</span>{" "}
                  <span className="text-muted-foreground">
                    · {tokens(totalTokens(usage.data.total))} tokens · {usage.data.total.reports} reports · last 30 days
                  </span>
                </p>
                {usage.data.total.unpriced_reports > 0 ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {usage.data.total.unpriced_reports} of {usage.data.total.reports} reports had no price; their cost isn&apos;t included.
                  </p>
                ) : null}
                <Link to="/v3/dashboard/usage" className="mt-2 inline-block text-xs underline-offset-2 hover:underline">
                  All usage
                </Link>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">{usage.loading ? "Loading…" : "No usage reported in the last 30 days."}</p>
            )}
          </Section>
          <Section title="Keys" count={keys.length}>
            {keys.length ? (
              <ul className="space-y-2 text-sm">
                {keys.map((k) => (
                  <li key={k.id} className="flex items-center gap-2">
                    <KeyRoundIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{k.key_prefix}…</span>
                    <Badge variant={k.status === "active" ? "secondary" : "outline"}>{k.status}</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No keys.</p>
            )}
            <p className="mt-3 text-xs text-muted-foreground">A key is shown once, when it&apos;s made. Lost it? Make a new key; the old one stops at once.</p>
            {canDrive ? (
              <>
                <Button size="sm" variant="outline" className="mt-2" onClick={() => setRotateOpen(true)}>
                  <KeyRoundIcon />
                  Make a new key
                </Button>
                <RotateKeyDialog agent={agent} open={rotateOpen} onOpenChange={setRotateOpen} />
              </>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">Owners and admins, or the person who added it, can make it a new key.</p>
            )}
          </Section>
        </aside>
      </div>

      <EditAgentDialog key={editOpen ? "open" : "closed"} agent={agent} open={editOpen} onOpenChange={setEditOpen} />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {agent.display_name}?</AlertDialogTitle>
            <AlertDialogDescription>Its keys stop working at once and it leaves every room. Tasks it worked on keep their history. This can&apos;t be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                deleteAgent(agentId)
                  .then(() => {
                    applyLiveUpdate((w) => ({ ...w, agents: w.agents.filter((a) => a.id !== agentId) }))
                    toast.success(`${agent.display_name} deleted`)
                    navigate("/v3/api-keys", { replace: true })
                  })
                  .catch((e: unknown) => toast.error("Couldn't delete the agent", { description: e instanceof Error ? e.message : undefined }))
              }}
            >
              Delete agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </V3Shell>
  )
}
