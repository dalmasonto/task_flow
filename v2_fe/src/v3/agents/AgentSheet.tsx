/// #1506: one agent, in the right-hand sheet (`?terminal=<agent id>`), from
/// anywhere: the sidebar's Live now, a member or @mention in a room, the agent
/// page. Two tabs: its live terminal, and its settings (project, model,
/// identity, how to reach it). The header names the project the agent belongs
/// to, so an agent opened from another context is never mistaken for a
/// different project's.
import { useState } from "react"
import { Link } from "react-router-dom"
import { BotIcon, MessageSquareIcon, PencilIcon, SettingsIcon, TerminalIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { isAgentOnline } from "@/lib/live-mappers"
import { cn } from "@/lib/utils"

import { mayManageKeys } from "../api-keys/api-keys-logic"
import { ActorAvatar } from "../components/actor-avatar"
import { guessModel, MODELS } from "../components/actor-models"
import { StateView } from "../components/state-view"
import { StatusChip } from "../components/status-chip"
import { TaskLink } from "../components/task-link"
import { myMembership } from "../invites/invites-logic"
import { timeAgo } from "../lib/time"
import { useWorkspace } from "../workspace"
import { AgentTerminal } from "./AgentTerminal"
import { EditAgentDialog } from "./EditAgentDialog"

type Tab = "terminal" | "settings"

const TABS: { id: Tab; label: string; icon: typeof TerminalIcon }[] = [
  { id: "terminal", label: "Terminal", icon: TerminalIcon },
  { id: "settings", label: "Settings", icon: SettingsIcon },
]

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] items-baseline gap-3 border-b border-border py-2.5 last:border-b-0">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  )
}

export function AgentSheet({ agentId }: { agentId: number }) {
  const { live, activeProject, projectTasks, currentUser } = useWorkspace()
  const now = useLivenessNow()
  const [tab, setTab] = useState<Tab>("terminal")
  const [editing, setEditing] = useState(false)
  const agent = live?.agents.find((a) => a.id === agentId)
  const project = live?.project.name ?? activeProject?.name ?? "this project"

  if (!agent) {
    return (
      <>
        <SheetTitle className="border-b border-border py-3 pr-12 pl-5 text-base font-semibold">Agent</SheetTitle>
        <SheetDescription className="sr-only">An agent&apos;s terminal and settings</SheetDescription>
        <StateView icon={BotIcon} title="This agent isn't in the project on screen" description={`It may belong to another project, or have been removed from ${project}.`} />
      </>
    )
  }

  const model = guessModel(agent.runtime) ?? guessModel(agent.display_name)
  const online = isAgentOnline(agent.id, live?.agents ?? [], live?.agentSessions ?? [], now)
  const working = projectTasks.find((t) => t.owner === agent.display_name && t.liveStatus === "in_progress")
  const mayEdit = mayManageKeys(agent, myMembership(live?.members ?? [], currentUser?.id), !!currentUser?.is_superuser)

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 border-b border-border py-3 pr-12 pl-5">
        <ActorAvatar model={model} name={agent.display_name} status={online ? (working ? "running" : "idle") : "offline"} size="md" />
        <div className="min-w-0 flex-1">
          <SheetTitle className="truncate text-base font-semibold">{agent.display_name}</SheetTitle>
          <SheetDescription className="truncate text-xs text-muted-foreground">
            {project}
            {working ? `, working on #${working.id}` : online ? ", online" : ", offline"}
          </SheetDescription>
        </div>
      </div>
      <div role="tablist" aria-label="Agent" className="flex shrink-0 gap-1 border-b border-border px-4">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "-mb-px flex h-10 items-center gap-1.5 border-b-2 px-2.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring",
              tab === t.id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <t.icon className="size-4" />
            {t.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
        {tab === "terminal" ? (
          <AgentTerminal agentId={agentId} tall />
        ) : (
          <div className="grid gap-5">
            <dl className="rounded-xl border border-border bg-card px-4">
              <Row label="Project">{project}</Row>
              <Row label="Status">
                {online ? (
                  <StatusChip tone={working ? "running" : "idle"} label={working ? "Working" : "Online"} />
                ) : (
                  <span className="text-muted-foreground">Offline{agent.last_seen_at ? `, seen ${timeAgo(agent.last_seen_at, now)}` : ""}</span>
                )}
              </Row>
              {working ? (
                <Row label="Working on">
                  <TaskLink task={Number(working.id)} className="text-link hover:underline">
                    #{working.id} {working.title}
                  </TaskLink>
                </Row>
              ) : null}
              <Row label="Model">{model ? MODELS[model].label : agent.model || agent.runtime || <span className="text-muted-foreground">Not set</span>}</Row>
              {agent.linked_user_label ? <Row label="Linked by">{agent.linked_user_label}</Row> : null}
              <Row label="Identity">
                <code className="font-mono text-xs break-all text-muted-foreground">{agent.identifier}</code>
              </Row>
            </dl>
            <div className="flex flex-wrap gap-2">
              {mayEdit ? (
                <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                  <PencilIcon />
                  Rename or change model
                </Button>
              ) : null}
              <Button size="sm" variant="outline" nativeButton={false} render={<Link to={`/chat?agent=${agent.id}`} />}>
                <MessageSquareIcon />
                Message
              </Button>
              <Button size="sm" variant="outline" nativeButton={false} render={<Link to={`/agents/${agent.id}`} />}>
                <BotIcon />
                Keys, instructions and sessions
              </Button>
            </div>
          </div>
        )}
      </div>
      {mayEdit ? <EditAgentDialog key={editing ? "open" : "closed"} agent={agent} open={editing} onOpenChange={setEditing} /> : null}
    </>
  )
}
