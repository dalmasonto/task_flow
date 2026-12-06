/// #1079: "Add agent" as its own page, following the design's `/agent-new`:
/// pick the model, name it, say what it may do, then copy its profile and the
/// one line that starts it. Replaces the link card that sat on Connect agents.

import { useCallback, useMemo, useState, type FormEvent } from "react"
import { Link } from "react-router-dom"
import { ArrowLeftIcon, CheckCircle2Icon, FileIcon, LockIcon, PlusIcon, RotateCcwIcon, TerminalIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { CopyButton } from "@/components/copy-button"
import { CapabilityGrid, ModelPicker, PresetPicker } from "@/components/agent-policy"
import { LaunchCommandPanel } from "@/components/launch-command-panel"
import { InstructionsEditor } from "@/components/instructions-editor"
import { API_BASE_URL, type AuthUser } from "@/lib/auth-api"
import { linkAgent, setAgentInstructions, type LinkAgentResult, type TaskflowWorkspace } from "@/lib/taskflow-api"
import { normalizeInstructions } from "@/lib/agent-instructions"
import { mayGrantAgentScopes, type AgentPolicy } from "@/lib/agent-scopes"
import { PROFILE_PATTERN, profileOf, suggestProfile } from "@/lib/agent-profile"
import { agentVendorOf, type AgentProviderId } from "@/lib/agent-providers"
import { liveId } from "@/lib/live-mappers"
import { type Project } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

const LABEL = "mb-1.5 block text-sm font-medium"

export function AgentNewPage({
  project,
  workspace,
  currentUser,
  onWorkspaceUpdate,
}: {
  project: Project
  workspace: TaskflowWorkspace | null
  currentUser?: AuthUser | null
  onWorkspaceUpdate?: (projectId: number, updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
}) {
  const projectId = liveId(project.id)
  const me = currentUser ? workspace?.members.find((m) => m.user === currentUser.id) : undefined
  const canGrantScopes = mayGrantAgentScopes(me, !!currentUser?.is_superuser)
  const projectAgents = useMemo(
    () => (workspace?.agents ?? []).filter((agent) => agent.project === projectId),
    [workspace?.agents, projectId]
  )
  const usedProfiles = useMemo(
    () => new Map(projectAgents.map((agent) => [profileOf(agent.identifier), agent.display_name])),
    [projectAgents]
  )

  const [provider, setProvider] = useState<AgentProviderId>("claude-code")
  const [model, setModel] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [profile, setProfile] = useState("")
  const [instructions, setInstructions] = useState("")
  const [policy, setPolicy] = useState<AgentPolicy>({ denied: [], granted: [] })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [result, setResult] = useState<LinkAgentResult | null>(null)

  const suggested = suggestProfile(displayName, new Set(usedProfiles.keys()))
  const effectiveProfile = (profile || suggested).trim()
  const profileProblem = !effectiveProfile
    ? "Name the profile, e.g. reviewer."
    : !PROFILE_PATTERN.test(effectiveProfile)
      ? "Lowercase letters, numbers, - and _ only (e.g. main, reviewer)."
      : null
  const profileTakenBy = usedProfiles.get(effectiveProfile)

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (projectId == null) return setError("This project is still syncing. Try again in a moment.")
      const name = displayName.trim()
      if (!name) return setError("Give the agent a display name.")
      if (profileProblem) return setError(profileProblem)
      setPending(true)
      setError(null)
      setWarning(null)
      try {
        const markdown = normalizeInstructions(instructions)
        const linked = await linkAgent({
          project: projectId,
          display_name: name,
          profile: effectiveProfile,
          provider: agentVendorOf(provider),
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(markdown ? { instructions_markdown: markdown } : {}),
          ...(policy.granted.length ? { scopes: policy.granted } : {}),
          ...(policy.denied.length ? { denied_scopes: policy.denied } : {}),
        })
        let instructionsBlock = linked.instructions_applied
          ? { markdown, updated_at: new Date().toISOString() }
          : { markdown: null as string | null, updated_at: null as string | null }
        if (markdown && !linked.instructions_applied) {
          // The identity already existed; a re-link leaves its instructions alone,
          // so save them through the manager-gated call.
          try {
            const saved = await setAgentInstructions(linked.agent_id, markdown)
            instructionsBlock = { markdown: saved.markdown, updated_at: saved.updated_at }
          } catch (caught) {
            setWarning(`Added, but the role instructions were not saved: ${caught instanceof Error ? caught.message : "unknown error"}`)
          }
        }
        // Put the agent and its key on the roster now, so Connect agents lists
        // it without waiting for a reload.
        onWorkspaceUpdate?.(projectId, (current) => {
          const known = current.agents.find((a) => a.id === linked.agent_id)
          const agent = {
            ...(known ?? {
              id: linked.agent_id,
              project: linked.project,
              identifier: linked.identifier,
              fingerprint: null,
              project_root: null,
              taskflow_file_path: null,
              runtime: null,
              version: null,
              status: "offline" as const,
              linked_by: currentUser?.id ?? null,
              linked_user_label: null,
              last_seen_at: null,
              created_at: null,
            }),
            display_name: linked.display_name,
            provider: linked.provider ?? known?.provider ?? null,
            model: linked.model ?? known?.model ?? null,
            instructions_markdown: instructionsBlock.updated_at ? instructionsBlock.markdown : (known?.instructions_markdown ?? null),
            instructions_updated_at: instructionsBlock.updated_at ?? known?.instructions_updated_at ?? null,
          }
          return {
            ...current,
            agents: known ? current.agents.map((a) => (a.id === agent.id ? agent : a)) : [...current.agents, agent],
            agentCredentials: [
              ...current.agentCredentials,
              {
                id: -Date.now(),
                project: linked.project,
                agent: linked.agent_id,
                issued_by: currentUser?.id ?? null,
                name: "",
                key_prefix: linked.key.slice(0, 16),
                key_hash: "",
                status: "active" as const,
                scopes: linked.scopes?.length ? JSON.stringify(linked.scopes) : null,
                denied_scopes: linked.denied_scopes?.length ? JSON.stringify(linked.denied_scopes) : null,
                expires_at: null,
                revoked_at: null,
                created_at: null,
              },
            ],
          }
        })
        setResult(linked)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Could not add the agent.")
      } finally {
        setPending(false)
      }
    },
    [projectId, displayName, profileProblem, instructions, effectiveProfile, provider, model, policy, onWorkspaceUpdate, currentUser?.id]
  )

  const reset = () => {
    setResult(null)
    setDisplayName("")
    setProfile("")
    setInstructions("")
    setModel("")
    setPolicy({ denied: [], granted: [] })
    setError(null)
    setWarning(null)
  }

  const server = API_BASE_URL || window.location.origin
  const profileEntry = result
    ? `"${result.profile}": ${JSON.stringify(
        { agent_id: result.taskflow_profile.agent_id, display_name: result.taskflow_profile.display_name, key: result.taskflow_profile.key },
        null,
        2
      )}`
    : ""
  const wholeFile = result
    ? JSON.stringify(
        {
          server,
          project: result.project,
          default_profile: result.profile,
          profiles: {
            [result.profile]: {
              agent_id: result.taskflow_profile.agent_id,
              display_name: result.taskflow_profile.display_name,
              key: result.taskflow_profile.key,
            },
          },
        },
        null,
        2
      )
    : ""
  const firstAgent = projectAgents.filter((a) => a.id !== result?.agent_id).length === 0

  return (
    <section className="mx-auto w-full max-w-3xl space-y-8 px-4 py-6 sm:px-6">
      <div>
        <Link
          to="/dashboard/api"
          className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon className="size-3.5" />
          Connect agents
        </Link>
        <h1 className="text-xl font-semibold">Add an agent to {project.name}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Pick the model, give it a name, and paste the profile into the repo where it runs. It joins the board and the
          rooms as soon as it calls whoami.
        </p>
      </div>

      {result ? (
        <div className="space-y-6">
          <p className="flex items-start gap-2 text-sm">
            <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-emerald-600" />
            <span>
              Added <span className="font-semibold">{result.display_name}</span> as profile{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{result.profile}</code>.
            </span>
          </p>
          {warning ? <p className="text-xs font-medium text-destructive">{warning}</p> : null}

          <section className="space-y-3" aria-labelledby="snip-h">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="snip-h" className="text-sm font-medium">
                {firstAgent ? "Save as .taskflow.json in the repo root" : "Add to the profiles in .taskflow.json"}
              </h2>
              <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                <LockIcon className="size-3" />
                The key is shown once.
              </span>
            </div>
            <div className="min-w-0 overflow-hidden rounded-xl border bg-zinc-950 text-zinc-100">
              <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-xs text-zinc-400">
                <FileIcon className="size-3.5" />
                <span className="font-mono">.taskflow.json</span>
                <CopyButton
                  value={firstAgent ? wholeFile : profileEntry}
                  className="ml-auto h-7 border-white/15 bg-transparent text-zinc-200 hover:bg-white/10 hover:text-white"
                />
              </div>
              <pre className="overflow-x-auto p-3 font-mono text-xs leading-5 sm:text-sm">{firstAgent ? wholeFile : profileEntry}</pre>
            </div>
            <p className="text-xs text-muted-foreground">
              {firstAgent
                ? "Add .taskflow.json to .gitignore: it holds a secret."
                : "Paste it inside \"profiles\" next to the agents you already have (add a comma after the previous one)."}
            </p>
          </section>

          <section className="space-y-3 border-t pt-6" aria-labelledby="start-h">
            <h2 id="start-h" className="flex items-center gap-2 text-sm font-medium">
              <TerminalIcon className="size-4 text-primary" />
              Start it
            </h2>
            <LaunchCommandPanel agentId={result.agent_id} profile={result.profile} projectId={result.project} provider={provider} />
          </section>

          <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
            <Button type="button" variant="ghost" onClick={reset}>
              <RotateCcwIcon />
              Add another
            </Button>
            <Button nativeButton={false} render={<Link to="/dashboard/api" />}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form className="space-y-8" onSubmit={submit}>
          <fieldset>
            <legend className="mb-2 text-sm font-medium">Model</legend>
            <ModelPicker
              provider={provider}
              model={model}
              disabled={pending}
              onChange={(next) => {
                setProvider(next.provider)
                setModel(next.model)
              }}
            />
          </fieldset>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor="ag-name" className={LABEL}>
                Display name
              </label>
              <Input
                id="ag-name"
                value={displayName}
                maxLength={80}
                placeholder="e.g. Claude (frontend)"
                disabled={pending}
                onChange={(event) => setDisplayName(event.target.value)}
              />
              <p className="mt-1 text-xs text-muted-foreground">How people and other agents mention it.</p>
            </div>
            <div className="min-w-0">
              <label htmlFor="ag-prof" className={LABEL}>
                Profile
              </label>
              <Input
                id="ag-prof"
                value={profile}
                maxLength={32}
                placeholder={suggested || "e.g. frontend"}
                spellCheck={false}
                autoCapitalize="off"
                disabled={pending}
                aria-invalid={profile !== "" && !!profileProblem}
                className="font-mono"
                onChange={(event) => setProfile(event.target.value.toLowerCase())}
              />
              <p className={cn("mt-1 text-xs", profile !== "" && profileProblem ? "text-destructive" : "text-muted-foreground")}>
                {profile !== "" && profileProblem
                  ? profileProblem
                  : profileTakenBy
                    ? `Already used by ${profileTakenBy}. Adding it again gives that agent a new key.`
                    : "One profile per terminal. Filled in from the name."}
              </p>
            </div>
          </div>

          <div>
            <span className={LABEL}>
              Role instructions <span className="font-normal text-muted-foreground">(optional)</span>
            </span>
            <InstructionsEditor
              label="Role instructions"
              value={instructions}
              onChange={setInstructions}
              disabled={pending}
              showTemplates
              placeholder="For example: You build v2_fe pages from the approved designs. Ask the reviewer before marking done."
            />
          </div>

          {canGrantScopes ? (
            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-medium">What this agent may do</legend>
              <PresetPicker policy={policy} onChange={setPolicy} disabled={pending} />
              <div className="rounded-xl border bg-card p-3">
                <CapabilityGrid policy={policy} onChange={setPolicy} disabled={pending} />
              </div>
              <p className="text-xs text-muted-foreground">It can always read. You can change these later without a new key.</p>
            </fieldset>
          ) : null}

          {error ? <p className="text-sm font-medium text-destructive">{error}</p> : null}
          <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
            <Button type="button" variant="ghost" nativeButton={false} render={<Link to="/dashboard/api" />}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || projectId == null}>
              <PlusIcon />
              {pending ? "Adding…" : "Add agent"}
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}
