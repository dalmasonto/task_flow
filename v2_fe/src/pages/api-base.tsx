import { API_BASE_URL } from "@/lib/auth-api"
import { BookOpenIcon, BotIcon, CheckCircle2Icon, FileJsonIcon, FileTextIcon, GitBranchIcon, KeyRoundIcon, LockIcon, PencilIcon, RotateCcwIcon, ShieldCheckIcon, TerminalIcon, Trash2Icon } from "lucide-react"
import { ConfirmDeleteDialog } from "@/components/confirm-delete-dialog"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/copy-button"
import { LaunchCommandDialog, LaunchCommandPanel } from "@/components/launch-command-panel"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { GithubNeedsConnectError, addGithubProjectRepo, deleteAgent, fetchGithubProjectStatus, linkAgent, setAgentInstructions, setGithubAutoMirror, setProjectAgentInstructions, setGithubPostAsMe, removeGithubProjectRepo, setDefaultGithubProjectRepo, type GithubProjectStatus, type LinkAgentResult, type TaskflowWorkspace, type UpdateAgentInput, updateAgent } from "@/lib/taskflow-api"
import { Input } from "@/components/ui/input"
import { AgentInstructionsDialog, InstructionsEditor } from "@/components/instructions-editor"
import { agentInstructionsOf, instructionsChanged, instructionsSnippet, latestInstructions, normalizeInstructions, patchAgentInstructions, patchProjectInstructions, type InstructionsBlock } from "@/lib/agent-instructions"
import { agentScopesOf, deniedCapabilitiesOf, mayGrantAgentScopes, policySummary, type AgentPolicy } from "@/lib/agent-scopes"
import { type AuthUser } from "@/lib/auth-api"
import { Link } from "react-router-dom"
import { PageShell } from "@/components/layout"
import { cn } from "@/lib/utils"
import { type Project } from "@/lib/workspace-view"
import { formatLiveDate, isSessionLive, liveId } from "@/lib/live-mappers"
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { PROFILE_PATTERN, profileOf, suggestProfile } from "@/lib/agent-profile"
import { AgentEditSheet, CapabilityGrid, PresetPicker, ProviderMark, ProviderPicker, type AgentEditDraft } from "@/components/agent-policy"
import { providerOf, type AgentProviderId } from "@/lib/agent-providers"

/// The install one-liners, as the MCP README and docs give them.
const INSTALL_SCRIPT = "curl -fsSL https://raw.githubusercontent.com/dalmasonto/task_flow/main/scripts/install.sh | sh"
const INSTALL_NPM = "npm install -g @dalmasonto/taskflow-mcp && taskflow init"

export function ApiBasePage({
  project,
  workspace,
  currentUser,
  onContract,
  onWorkspaceUpdate,
}: {
  project: Project
  workspace: TaskflowWorkspace | null
  /// The signed-in user, for the one control on this page whose visibility
  /// depends on their ROLE (#605's scope checkbox) — the backend enforces the
  /// same rule regardless, this only hides a button that would 403.
  currentUser?: AuthUser | null
  onContract: () => void
  onUpdateProject?: (event: FormEvent<HTMLFormElement>) => void
  /// App's `applyWorkspaceUpdate`: an instructions save patches the shared
  /// workspace with the PUT's reply, so the saved value survives navigating away.
  onWorkspaceUpdate?: (projectId: number, updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
}) {
  const agents = useMemo(() => workspace?.agents ?? [], [workspace?.agents])
  const numericProjectId = liveId(project.id)
  // #605: who may grant a scope — an ACTIVE owner/admin (or a superuser), the
  // same rule the backend applies at link time.
  const me = currentUser ? workspace?.members.find((member) => member.user === currentUser.id) : undefined
  const canGrantScopes = mayGrantAgentScopes(me, !!currentUser?.is_superuser)
  // Agents linked from this page, shown at once: the roster in `workspace` is
  // the core load's and is not refetched by a link, so without these a new
  // agent would not appear until a reload.
  // Agents deleted from this page, hidden at once for the same reason.
  const [deletedAgentIds, setDeletedAgentIds] = useState<number[]>([])
  const [localInstructions, setLocalInstructions] = useState<Record<number, InstructionsBlock>>({})
  const [justLinked, setJustLinked] = useState<{
    agent: TaskflowWorkspace["agents"][number]
    keyPrefix: string
    scopesText: string | null
    deniedText: string | null
  }[]>([])
  const projectAgents = useMemo(() => {
    if (numericProjectId == null) return []
    const known = agents.filter((agent) => agent.project === numericProjectId)
    const extra = justLinked
      .map((entry) => entry.agent)
      .filter((agent) => agent.project === numericProjectId && !known.some((k) => k.id === agent.id))
    return [...known, ...extra].filter((agent) => !deletedAgentIds.includes(agent.id))
  }, [agents, justLinked, numericProjectId, deletedAgentIds])
  const credentials = useMemo(
    () => [
      ...(workspace?.agentCredentials ?? []),
      ...justLinked.map((entry, index) => ({
        id: -1 - index,
        project: entry.agent.project,
        agent: entry.agent.id,
        issued_by: null,
        name: "",
        key_prefix: entry.keyPrefix,
        key_hash: "",
        status: "active" as const,
        scopes: entry.scopesText,
        denied_scopes: entry.deniedText,
        expires_at: null,
        revoked_at: null,
        created_at: null,
      })),
    ],
    [workspace?.agentCredentials, justLinked]
  )
  /// Record a saved agent block: patch the workspace roster (the durable copy)
  /// and keep it locally too, for an agent linked here that the roster does not
  /// list yet.
  const recordAgentInstructions = useCallback(
    (agentId: number, block: InstructionsBlock) => {
      setLocalInstructions((current) => ({ ...current, [agentId]: block }))
      if (numericProjectId != null) {
        onWorkspaceUpdate?.(numericProjectId, (current) => ({
          ...current,
          agents: patchAgentInstructions(current.agents, agentId, block),
        }))
      }
    },
    [numericProjectId, onWorkspaceUpdate]
  )

  const [ghStatus, setGhStatus] = useState<GithubProjectStatus | null>(null)
  const [ghRepoInput, setGhRepoInput] = useState("")
  const [ghBusy, setGhBusy] = useState(false)
  const [ghError, setGhError] = useState<string | null>(null)
  useEffect(() => {
    if (numericProjectId === null) return
    let active = true
    void fetchGithubProjectStatus(numericProjectId)
      .then((status) => {
        if (!active) return
        setGhStatus(status)
        setGhRepoInput(status.github_repo ?? "")
      })
      .catch(() => {
        if (active) setGhStatus(null)
      })
    return () => {
      active = false
    }
  }, [numericProjectId])

  return (
    <PageShell
      eyebrow={project.name}
      title="Connect agents"
      description="Install the TaskFlow MCP, link a coding agent to this project, and see every agent you have linked."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href={DOCS_URL} target="_blank" rel="noreferrer" />}
          >
            <BookOpenIcon />
            Docs
          </Button>
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href="/llms.txt" target="_blank" rel="noreferrer" title="A plain-text guide to TaskFlow for AI agents" />}
          >
            <BotIcon />
            llms.txt
          </Button>
          <Button size="sm" variant="outline" onClick={onContract}>
            <FileJsonIcon />
            API Contract
          </Button>
        </div>
      }
    >
      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <InstallCard />
        <LinkAgentCard
          projectId={numericProjectId}
          projectAgents={projectAgents}
          canGrantScopes={canGrantScopes}
          onLinked={(linked, instructions) => {
            // A re-link's fallback save (or a create with instructions) lands in
            // the workspace like any other save, not only in the hidden entry.
            if (instructions.updated_at) recordAgentInstructions(linked.agent_id, instructions)
            setJustLinked((current) => [
              ...current,
              {
                agent: {
                  id: linked.agent_id,
                  project: linked.project,
                  display_name: linked.display_name,
                  identifier: linked.identifier,
                  fingerprint: null,
                  project_root: null,
                  taskflow_file_path: null,
                  runtime: null,
                  version: null,
                  status: "offline" as const,
                  linked_by: null,
                  linked_user_label: null,
                  last_seen_at: null,
                  instructions_markdown: instructions.markdown,
                  instructions_updated_at: instructions.updated_at,
                  provider: linked.provider ?? null,
                  model: linked.model ?? null,
                  created_at: null,
                },
                keyPrefix: linked.key.slice(0, 16),
                // #605: the scopes the freshly-minted key carries, in the same
                // canonical JSON form the credential row stores, so the badge
                // shows for a just-linked agent without re-reading the table.
                scopesText: linked.scopes?.length ? JSON.stringify(linked.scopes) : null,
                // #700: the denials ride along the same way, so a just-linked
                // restricted key badges correctly without a reload.
                deniedText: linked.denied_scopes?.length ? JSON.stringify(linked.denied_scopes) : null,
              },
            ])
          }}
        />
      </div>

      <AgentsList
        agents={projectAgents}
        sessions={workspace?.agentSessions ?? []}
        credentials={credentials}
        onDelete={async (agentId) => {
          await deleteAgent(agentId)
          setDeletedAgentIds((current) => [...current, agentId])
        }}
        instructionsOf={(agent) => latestInstructions(agentInstructionsOf(agent), localInstructions[agent.id])}
        onSaveInstructions={async (agentId, markdown) => {
          const saved = await setAgentInstructions(agentId, markdown)
          recordAgentInstructions(agentId, { markdown: saved.markdown, updated_at: saved.updated_at })
        }}
        canChangePermissions={canGrantScopes}
        onUpdate={async (agentId, input) => {
          const saved = await updateAgent(agentId, input)
          // #1078: patch both copies the page reads — the shared workspace (the
          // durable one) and the just-linked list (agents the roster has not
          // caught up with yet). The key is unchanged; only its policy moved.
          const scopesText = saved.scopes.length ? JSON.stringify(saved.scopes) : null
          const deniedText = saved.denied_scopes.length ? JSON.stringify(saved.denied_scopes) : null
          setJustLinked((current) =>
            current.map((entry) =>
              entry.agent.id === agentId ? { ...entry, agent: { ...entry.agent, ...saved.agent }, scopesText, deniedText } : entry
            )
          )
          if (numericProjectId != null) {
            onWorkspaceUpdate?.(numericProjectId, (current) => ({
              ...current,
              agents: current.agents.map((agent) => (agent.id === agentId ? { ...agent, ...saved.agent } : agent)),
              agentCredentials: current.agentCredentials.map((c) =>
                c.agent === agentId && c.status === "active" ? { ...c, scopes: scopesText, denied_scopes: deniedText } : c
              ),
            }))
          }
        }}
      />

      {workspace?.project && workspace.project.id === numericProjectId ? (
        <ProjectInstructionsCard
          key={workspace.project.id}
          project={workspace.project}
          onSaved={(block) =>
            onWorkspaceUpdate?.(workspace.project.id, (current) => ({
              ...current,
              project: patchProjectInstructions(current.project, block),
            }))
          }
        />
      ) : null}

      <section className="rounded-lg border bg-card p-4 shadow-sm">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <GitBranchIcon className="size-4 text-primary" />
          GitHub
        </div>
        {numericProjectId === null ? (
          <p className="mt-2 text-sm text-muted-foreground">Save this project before linking GitHub.</p>
        ) : !ghStatus ? (
          <p className="mt-2 text-sm text-muted-foreground">Loading…</p>
        ) : (
          <>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              {/* #606: a project may span several repos. Tasks that name none
                  use the default; a task can name one of these. */}
              Link this project to one or more GitHub repositories to publish tasks as issues. Tasks use the default
              repo unless they name another.
            </p>
            {!ghStatus.user_connected ? (
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-500">
                <Link to="/account/settings" className="underline">
                  Connect your GitHub account
                </Link>{" "}
                first to link a repo or post as yourself.
              </p>
            ) : null}
            <div className="mt-3 flex items-end gap-2">
              <label className="grid flex-1 gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Repository (owner/name)</span>
                <Input
                  value={ghRepoInput}
                  onChange={(event) => setGhRepoInput(event.target.value)}
                  placeholder="acme/widgets"
                />
              </label>
              <Button
                size="sm"
                disabled={ghBusy || !ghStatus.user_connected || !ghRepoInput.trim() || numericProjectId === null}
                onClick={async () => {
                  if (numericProjectId === null) return
                  setGhBusy(true)
                  setGhError(null)
                  try {
                    // #606: one call adds a repo; the FIRST one also becomes
                    // the default and mirrors the legacy `github_repo` column,
                    // so a project that had none is linked by the same action.
                    await addGithubProjectRepo(numericProjectId, ghRepoInput.trim())
                    setGhRepoInput("")
                    const refreshed = await fetchGithubProjectStatus(numericProjectId)
                    setGhStatus(refreshed)
                  } catch (error) {
                    setGhError(
                      error instanceof GithubNeedsConnectError
                        ? "Connect your GitHub account first."
                        : (error as Error).message,
                    )
                  } finally {
                    setGhBusy(false)
                  }
                }}
              >
                Add repo
              </Button>
            </div>
            {ghStatus.project_linked && ghStatus.github_repo ? (
              <div className="mt-2 space-y-1">
                {((ghStatus.repos?.length ? ghStatus.repos : [{ repo: ghStatus.github_repo, is_default: true }])).map(
                  (row) => (
                    <div key={row.repo} className="flex items-center gap-2 text-xs">
                      <span className="font-mono">{row.repo}</span>
                      {row.is_default ? (
                        <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                          default
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="text-[10px] text-muted-foreground underline hover:text-foreground"
                          disabled={ghBusy}
                          onClick={async () => {
                            if (numericProjectId === null) return
                            setGhBusy(true)
                            setGhError(null)
                            try {
                              await setDefaultGithubProjectRepo(numericProjectId, row.repo)
                              setGhStatus(await fetchGithubProjectStatus(numericProjectId))
                            } catch (error) {
                              setGhError((error as Error).message)
                            } finally {
                              setGhBusy(false)
                            }
                          }}
                        >
                          make default
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-[10px] text-muted-foreground underline hover:text-destructive"
                        disabled={ghBusy}
                        onClick={async () => {
                          if (numericProjectId === null) return
                          setGhBusy(true)
                          setGhError(null)
                          try {
                            await removeGithubProjectRepo(numericProjectId, row.repo)
                            setGhStatus(await fetchGithubProjectStatus(numericProjectId))
                          } catch (error) {
                            setGhError((error as Error).message)
                          } finally {
                            setGhBusy(false)
                          }
                        }}
                      >
                        remove
                      </button>
                    </div>
                  ),
                )}
              </div>
            ) : null}
            {ghError ? <p className="mt-2 text-xs text-destructive">{ghError}</p> : null}
            <div className="mt-4 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium">Let TaskFlow post issue comments as me</p>
                <p className="text-xs text-muted-foreground">
                  Opt in per project. Comments go out under your own GitHub identity.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={ghStatus.post_as_me}
                aria-label="Post issue comments as me"
                disabled={numericProjectId === null}
                onClick={async () => {
                  if (numericProjectId === null) return
                  const next = !ghStatus.post_as_me
                  setGhStatus({ ...ghStatus, post_as_me: next })
                  try {
                    await setGithubPostAsMe(numericProjectId, next)
                  } catch {
                    setGhStatus({ ...ghStatus, post_as_me: !next })
                  }
                }}
                className={cn(
                  "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors",
                  ghStatus.post_as_me ? "bg-primary" : "bg-input",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-5 transform rounded-full bg-background shadow transition-transform",
                    ghStatus.post_as_me ? "translate-x-5" : "translate-x-0.5",
                  )}
                />
              </button>
            </div>
            <div className="mt-4 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium">Auto-mirror comments to the issue</p>
                <p className="text-xs text-muted-foreground">
                  Owner/admin. When on, task comments post to the issue automatically — each
                  still under the commenter's own key, only if they've opted in.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={ghStatus.auto_mirror}
                aria-label="Auto-mirror comments to the issue"
                disabled={numericProjectId === null || !ghStatus.project_linked}
                onClick={async () => {
                  if (numericProjectId === null) return
                  const next = !ghStatus.auto_mirror
                  setGhStatus({ ...ghStatus, auto_mirror: next })
                  try {
                    await setGithubAutoMirror(numericProjectId, next)
                  } catch (error) {
                    setGhStatus({ ...ghStatus, auto_mirror: !next })
                    setGhError(
                      error instanceof GithubNeedsConnectError
                        ? "Connect GitHub first."
                        : (error as Error).message,
                    )
                  }
                }}
                className={cn(
                  "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
                  ghStatus.auto_mirror ? "bg-primary" : "bg-input",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-5 transform rounded-full bg-background shadow transition-transform",
                    ghStatus.auto_mirror ? "translate-x-5" : "translate-x-0.5",
                  )}
                />
              </button>
            </div>
          </>
        )}
      </section>
    </PageShell>
  )
}

/// Step 1: get the MCP onto the machine. `taskflow init` then registers it with
/// the coding agent (Claude Code, Codex, Gemini CLI, Cursor, opencode).
/// The app's tabs mark the active tab with a faint underline — fine for a
/// page's sections, but these tabs are a CHOICE (which OS, which file), so they
/// The v2 docs site. `/llms.txt` is the web app's own (v2_fe/public).
const DOCS_URL = "https://dalmasonto.github.io/task_flow/docs/v2.0.0"

/// read as a segmented control: the active option is a raised chip.
const SEGMENTED_LIST = "w-fit gap-1 rounded-lg border-0 bg-muted p-1"
const SEGMENTED_TRIGGER =
  "rounded-md px-3 py-1.5 text-sm font-medium normal-case tracking-normal after:hidden data-[active]:bg-background data-[active]:text-foreground data-[active]:shadow-sm"

function InstallCard() {
  return (
    <section className="rounded-lg border bg-card p-4 shadow-sm">
      <StepTitle n={1} icon={<TerminalIcon className="size-4 text-primary" />}>
        Install the TaskFlow MCP
      </StepTitle>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        One command installs it and runs <code className="rounded bg-muted px-1 py-0.5 text-xs">taskflow init</code>,
        which sets it up in Claude Code, Codex, Gemini CLI, Cursor or opencode for you.
      </p>
      <Tabs defaultValue="script" className="mt-3">
        <TabsList className={SEGMENTED_LIST}>
          <TabsTrigger value="script" className={SEGMENTED_TRIGGER}>macOS / Linux</TabsTrigger>
          <TabsTrigger value="npm" className={SEGMENTED_TRIGGER}>npm (any OS)</TabsTrigger>
        </TabsList>
        <TabsContent value="script" className="mt-3">
          <CommandLine command={INSTALL_SCRIPT} />
        </TabsContent>
        <TabsContent value="npm" className="mt-3">
          <CommandLine command={INSTALL_NPM} />
        </TabsContent>
      </Tabs>
      <p className="mt-3 text-xs leading-5 text-muted-foreground">
        Then link an agent (step 2), save its credential in your repo (step 3), restart the agent, and ask it to call{" "}
        <code className="rounded bg-muted px-1 py-0.5">whoami</code>.{" "}
        <a href={`${DOCS_URL}/getting-started`} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
          Setup guide
        </a>
        {" · "}
        <a href={`${DOCS_URL}/self-hosting`} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
          Self-host to keep your data on your servers
        </a>
      </p>
    </section>
  )
}

function StepTitle({ n, icon, children }: { n: number; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-sm font-semibold">
      <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary/10 text-[11px] font-bold text-primary">
        {n}
      </span>
      {icon}
      {children}
    </div>
  )
}

function CommandLine({ command }: { command: string }) {
  return (
    <div className="mt-2 flex items-center gap-2 rounded-lg border bg-background p-2">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">{command}</code>
      <CopyButton value={command} />
    </div>
  )
}

/// Copies `value` to the clipboard and briefly flips to a "Copied" state so the
/// user gets feedback. Falls back silently if the Clipboard API is unavailable.


/// Steps 2 and 3: mint a credential, then save it. The key is shown ONCE, so the
/// saving instructions live right here with it.
///
/// What to save depends on the repo: a project whose other agents already sit in
/// a `.taskflow.json` needs only the NEW profile added to that file's `profiles`;
/// the first agent needs the whole file. Both are offered, and the one that fits
/// this project is shown first.
export function LinkAgentCard({
  projectId,
  projectAgents,
  canGrantScopes = false,
  onLinked,
}: {
  projectId: number | null
  projectAgents: TaskflowWorkspace["agents"]
  /// #605: show the "can manage agents" checkbox. True only for an active
  /// owner/admin (or superuser) — the server refuses the scope for anyone else,
  /// so offering it would only produce a 403.
  canGrantScopes?: boolean
  /// Called with each new link, so the page can list the agent at once.
  onLinked?: (linked: LinkAgentResult, instructions: InstructionsBlock) => void
}) {
  const usedProfiles = useMemo(
    () => new Map(projectAgents.map((agent) => [profileOf(agent.identifier), agent.display_name])),
    [projectAgents]
  )
  const [displayName, setDisplayName] = useState("")
  const [profile, setProfile] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<LinkAgentResult | null>(null)
  /// Whether the project already had agents when this one was linked — decides
  /// which save form is shown first.
  const [hadAgents, setHadAgents] = useState(false)
  const [instructions, setInstructions] = useState("")
  const [instructionsWarning, setInstructionsWarning] = useState<string | null>(null)
  /// #605: mint the key with `agents:manage`, so this agent can run the rest of
  /// the project's agent setup itself. Off by default — an ordinary agent key is
  /// the safer, common case.
  /// #700: unchecked default-on capabilities (sent as `denied_scopes`) and
  /// checked default-off ones (sent as `scopes`). Two lists because the backend
  /// keeps two columns; the single checkbox list above is their UI.
  /// #1078: the permissions as one (denied, granted) pair, set by a preset or
  /// the full grid under Advanced.
  const [policy, setPolicy] = useState<AgentPolicy>({ denied: [], granted: [] })
  const deniedCapabilities = policy.denied
  const grantedScopes = policy.granted
  const [provider, setProvider] = useState<AgentProviderId>("claude-code")
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // #1078: the profile is derived from the name (the first agent is `main`, the
  // profile the MCP picks by default) and only typed when the human opens
  // Advanced and overrides it.
  const suggested = suggestProfile(displayName, new Set(usedProfiles.keys()))
  const effectiveProfile = (profile || suggested).trim()
  const profileProblem = !effectiveProfile
    ? "Name the profile, e.g. reviewer."
    : !PROFILE_PATTERN.test(effectiveProfile)
      ? "Lowercase letters, numbers, - and _ only (e.g. main, reviewer)."
      : null
  const profileTakenBy = usedProfiles.get(effectiveProfile)

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (projectId == null) {
        setError("This project is still syncing — try again in a moment.")
        return
      }
      const name = displayName.trim()
      if (!name) {
        setError("Enter a display name for the agent.")
        return
      }
      if (profileProblem) {
        // The profile field lives under Advanced; open it so the problem is
        // next to the field that fixes it.
        setAdvancedOpen(true)
        setError(profileProblem)
        return
      }
      setPending(true)
      setError(null)
      try {
        setHadAgents(projectAgents.length > 0)
        const markdown = normalizeInstructions(instructions)
        const linked = await linkAgent({
          project: projectId,
          display_name: name,
          profile: effectiveProfile,
          provider,
          ...(markdown ? { instructions_markdown: markdown } : {}),
          // #605/#700: only send what changed — absent lists mean "no grant,
          // nothing denied", which is the ordinary key.
          ...(grantedScopes.length ? { scopes: grantedScopes } : {}),
          ...(deniedCapabilities.length ? { denied_scopes: deniedCapabilities } : {}),
        })
        let block: InstructionsBlock = linked.instructions_applied
          ? { markdown, updated_at: new Date().toISOString() }
          : { markdown: null, updated_at: null }
        setInstructionsWarning(null)
        if (markdown && !linked.instructions_applied) {
          // The identity already existed, so the link left its instructions alone
          // (only its manager may change them). Save them through the gated call.
          try {
            const saved = await setAgentInstructions(linked.agent_id, markdown)
            block = { markdown: saved.markdown, updated_at: saved.updated_at }
          } catch (caught) {
            setInstructionsWarning(
              `Linked, but the role instructions were not saved: ${caught instanceof Error ? caught.message : "unknown error"}`
            )
          }
        }
        setResult(linked)
        onLinked?.(linked, block)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Could not link the agent.")
      } finally {
        setPending(false)
      }
    },
    [projectId, displayName, profileProblem, effectiveProfile, projectAgents.length, onLinked, instructions, grantedScopes, deniedCapabilities, provider]
  )

  const handleReset = useCallback(() => {
    setResult(null)
    setError(null)
    setDisplayName("")
    setProfile("")
    setInstructions("")
    setInstructionsWarning(null)
    setPolicy({ denied: [], granted: [] })
    setAdvancedOpen(false)
  }, [])

  // The BACKEND origin, not this page's: an agent runs headless and must not
  // depend on the frontend being up (in dev the app is Vite on :5173, proxying
  // /api to :8000). `API_BASE_URL` is the real backend when configured; the page
  // origin covers a same-origin deployment.
  const server = API_BASE_URL || window.location.origin
  const entry = result
    ? {
        agent_id: result.taskflow_profile.agent_id,
        key: result.taskflow_profile.key,
        display_name: result.taskflow_profile.display_name,
      }
    : null
  const profileSnippet = result && entry ? `"${result.profile}": ${JSON.stringify(entry, null, 2)}` : ""
  const fileSnippet =
    result && entry
      ? JSON.stringify(
          { server, project: result.project, default_profile: result.profile, profiles: { [result.profile]: entry } },
          null,
          2
        )
      : ""

  return (
    <section className="rounded-lg border bg-card p-4 shadow-sm">
      {result ? (
        <div className="space-y-3">
          <StepTitle n={3} icon={<KeyRoundIcon className="size-4 text-primary" />}>
            Save the credential in your repo
          </StepTitle>
          <p className="flex items-start gap-2 text-sm leading-6 text-muted-foreground">
            <CheckCircle2Icon className="mt-1 size-4 shrink-0 text-emerald-600" />
            <span>
              Linked <span className="font-semibold text-foreground">{result.display_name}</span> as profile{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{result.profile}</code>.
            </span>
          </p>
          {instructionsWarning ? <p className="text-xs font-medium text-rose-600">{instructionsWarning}</p> : null}
          <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300">
            <LockIcon className="size-3.5 shrink-0" />
            The key below is shown once and cannot be recovered — save it now.
          </div>

          <Tabs defaultValue={hadAgents ? "entry" : "file"}>
            <TabsList className={SEGMENTED_LIST}>
              <TabsTrigger value="entry" className={SEGMENTED_TRIGGER}>Add to existing .taskflow.json</TabsTrigger>
              <TabsTrigger value="file" className={SEGMENTED_TRIGGER}>New .taskflow.json</TabsTrigger>
            </TabsList>
            <TabsContent value="entry" className="mt-3 space-y-2">
              <p className="text-xs leading-5 text-muted-foreground">
                Paste this inside <code className="rounded bg-muted px-1 py-0.5">"profiles"</code> in the{" "}
                <code className="rounded bg-muted px-1 py-0.5">.taskflow.json</code> your other agents already use (add a
                comma after the previous profile).
              </p>
              <Snippet value={profileSnippet} />
            </TabsContent>
            <TabsContent value="file" className="mt-3 space-y-2">
              <p className="text-xs leading-5 text-muted-foreground">
                Save this as <code className="rounded bg-muted px-1 py-0.5">.taskflow.json</code> in the repo root and add
                it to <code className="rounded bg-muted px-1 py-0.5">.gitignore</code> — it holds a secret.
              </p>
              <Snippet value={fileSnippet} />
            </TabsContent>
          </Tabs>

          <div className="grid gap-2 border-t pt-3">
            <StepTitle n={4} icon={<TerminalIcon className="size-4 text-primary" />}>
              Start it
            </StepTitle>
            <LaunchCommandPanel
              agentId={result.agent_id}
              profile={result.profile}
              projectId={result.project}
              provider={provider}
            />
          </div>
          <Button type="button" variant="outline" size="sm" onClick={handleReset}>
            <RotateCcwIcon />
            Link another agent
          </Button>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={handleSubmit}>
          <StepTitle n={2} icon={<BotIcon className="size-4 text-primary" />}>
            Link a coding agent
          </StepTitle>
          <p className="text-sm leading-6 text-muted-foreground">
            Creates the agent's identity in this project and a key for it.
          </p>
          <label className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="e.g. Claude (builder)"
              maxLength={80}
              disabled={pending}
            />
            <span className="text-xs text-muted-foreground">
              How it appears in chat, on tasks and in activity.
              {effectiveProfile && !profileProblem ? (
                <>
                  {" "}Profile <code className="rounded bg-muted px-1 py-0.5">{effectiveProfile}</code>.
                </>
              ) : null}
            </span>
          </label>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Runs under</span>
            <ProviderPicker value={provider} onChange={setProvider} disabled={pending} />
          </div>
          {canGrantScopes ? (
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Permissions</span>
              <PresetPicker policy={policy} onChange={setPolicy} disabled={pending} />
            </div>
          ) : null}
          <details
            className="group rounded-lg border bg-muted/30"
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen((event.currentTarget as HTMLDetailsElement).open)}
          >
            <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground">
              <span className="inline-block transition-transform group-open:rotate-90">›</span> Advanced: profile,
              instructions{canGrantScopes ? ", each permission" : ""}
            </summary>
            <div className="grid gap-4 border-t p-3">
              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Profile</span>
                <Input
                  value={profile}
                  onChange={(event) => setProfile(event.target.value.toLowerCase())}
                  placeholder={suggested || "e.g. reviewer"}
                  maxLength={32}
                  spellCheck={false}
                  autoCapitalize="off"
                  disabled={pending}
                  aria-invalid={!!profileProblem}
                  className="font-mono"
                />
                <span className={cn("text-xs", profileProblem && (profile !== "" || error) ? "text-rose-600" : "text-muted-foreground")}>
                  {profileProblem && (profile !== "" || error)
                    ? profileProblem
                    : profileTakenBy
                      ? `Already used by ${profileTakenBy}. Pick another name to keep both in one .taskflow.json.`
                      : "The identity's key inside .taskflow.json. Filled in from the name; type to override."}
                </span>
              </label>
              <div className="grid gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Role &amp; instructions (optional)</span>
                <InstructionsEditor
                  label="Role & instructions"
                  value={instructions}
                  onChange={setInstructions}
                  disabled={pending}
                  showTemplates
                  placeholder={"## Role\nWhat this agent is for, what it owns, and the conventions it follows."}
                />
                <span className="text-xs text-muted-foreground">
                  Markdown the agent reads through <code className="rounded bg-muted px-1 py-0.5">whoami</code>. Edit it
                  any time; the agent picks up changes on its next whoami.
                </span>
              </div>
              {canGrantScopes ? (
                <div className="grid gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Each permission</span>
                  <p className="text-xs text-muted-foreground">
                    It still reads everything; unticked groups just cannot be changed. You can change these later
                    without a new key.
                  </p>
                  <CapabilityGrid policy={policy} onChange={setPolicy} disabled={pending} />
                </div>
              ) : null}
            </div>
          </details>
          {error ? <p className="text-xs font-medium text-rose-600">{error}</p> : null}
          <Button type="submit" size="sm" disabled={pending || projectId == null}>
            <BotIcon />
            {pending ? "Linking…" : "Link agent"}
          </Button>
        </form>
      )}
    </section>
  )
}

function Snippet({ value }: { value: string }) {
  return (
    <div className="relative">
      <pre className="max-h-72 overflow-auto rounded-lg border bg-background p-3 pr-24 font-mono text-xs leading-5">{value}</pre>
      <CopyButton value={value} className="absolute top-2 right-2" />
    </div>
  )
}

/// Every agent linked to this project: who it is, whether it is online, and
/// what credential it holds — the page's answer to "which agents do I have?".
export function AgentsList({
  agents,
  sessions,
  credentials,
  onDelete,
  instructionsOf,
  onSaveInstructions,
  onUpdate,
  canChangePermissions = false,
}: {
  agents: TaskflowWorkspace["agents"]
  sessions: TaskflowWorkspace["agentSessions"]
  credentials: TaskflowWorkspace["agentCredentials"]
  onDelete?: (agentId: number) => Promise<void>
  instructionsOf?: (agent: TaskflowWorkspace["agents"][number]) => InstructionsBlock
  onSaveInstructions?: (agentId: number, markdown: string | null) => Promise<void>
  /// #1078: save the Edit-agent sheet. `input` carries only what changed.
  onUpdate?: (agentId: number, input: UpdateAgentInput) => Promise<void>
  /// #1078: an owner/admin (or superuser) — the only callers whose permission
  /// edits the server accepts.
  canChangePermissions?: boolean
}) {
  const now = useLivenessNow()
  const [toDelete, setToDelete] = useState<TaskflowWorkspace["agents"][number] | null>(null)
  const [editing, setEditing] = useState<TaskflowWorkspace["agents"][number] | null>(null)
  const [editingAgent, setEditingAgent] = useState<TaskflowWorkspace["agents"][number] | null>(null)
  const [launching, setLaunching] = useState<TaskflowWorkspace["agents"][number] | null>(null)
  const policyOfAgent = (agentId: number): AgentPolicy => {
    const active = credentials.find((c) => c.agent === agentId && c.status === "active")
    return active ? { denied: deniedCapabilitiesOf(active), granted: agentScopesOf(active) } : { denied: [], granted: [] }
  }
  const blockOf = (agent: TaskflowWorkspace["agents"][number]) => (instructionsOf ? instructionsOf(agent) : agentInstructionsOf(agent))
  return (
    <section className="rounded-lg border bg-card shadow-sm">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <BotIcon className="size-4 text-primary" />
          Agents in this project
        </div>
        <span className="text-xs text-muted-foreground">
          {agents.length} linked · {agents.filter((a) => sessions.some((s) => s.agent === a.id && isSessionLive(s, now))).length} online
        </span>
      </div>
      {agents.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-muted-foreground">
          No agents yet. Link one above — it appears here as soon as it is created.
        </p>
      ) : (
        <ul className="divide-y">
          {agents.map((agent) => {
            const live = sessions.filter((s) => s.agent === agent.id && isSessionLive(s, now))
            const lastSeen = [agent.last_seen_at, ...sessions.filter((s) => s.agent === agent.id).map((s) => s.last_seen_at)]
              .filter((v): v is string => !!v)
              .sort()
              .pop()
            const keys = credentials.filter((c) => c.agent === agent.id)
            const active = keys.find((c) => c.status === "active")
            // #1078: ONE chip for what the live key may do — the preset's name
            // ("Builder", "Read-only") or "n of m permissions"; the detail is in
            // the Edit sheet, not spread across the row.
            const summary = active ? policySummary(policyOfAgent(agent.id)) : null
            const profile = profileOf(agent.identifier)
            const snippet = instructionsSnippet(blockOf(agent).markdown)
            return (
              <li key={agent.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <span className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <BotIcon className="size-4" />
                  <ProviderMark provider={agent.provider} className="absolute -top-1 -left-1 size-4 border border-card text-[7px]" />
                  <span
                    className={cn(
                      "absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-card",
                      live.length ? "bg-emerald-500" : "bg-zinc-400"
                    )}
                    title={live.length ? "Online" : "Offline"}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium">{agent.display_name}</span>
                    {profile ? (
                      <code className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{profile}</code>
                    ) : null}
                    {snippet ? (
                      <span
                        className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary"
                        title={snippet}
                      >
                        <FileTextIcon className="size-3" />
                        Instructions
                      </span>
                    ) : null}
                    <span className={cn("text-xs", live.length ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")}>
                      {live.length ? `Online${live.length > 1 ? ` · ${live.length} sessions` : ""}` : "Offline"}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {[
                      lastSeen ? `Last seen ${formatLiveDate(lastSeen, "—")}` : "Never connected",
                      agent.linked_user_label ? `linked by ${agent.linked_user_label}` : null,
                      agent.project_root,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="flex flex-col items-end gap-1 text-xs">
                  {active ? (
                    <span className="inline-flex items-center gap-1 font-mono text-muted-foreground" title="Active key (prefix)">
                      <KeyRoundIcon className="size-3.5" />
                      {active.key_prefix}…
                    </span>
                  ) : (
                    <span className="text-rose-600">No active key</span>
                  )}
                  {summary ? (
                    <span
                      className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                      title="What this key may change. It can always read."
                    >
                      <ShieldCheckIcon className="size-3" />
                      {summary}
                    </span>
                  ) : null}
                </div>
                {profile ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    title={`The command that starts ${agent.display_name}`}
                    onClick={() => setLaunching(agent)}
                  >
                    <TerminalIcon />
                    Run
                  </Button>
                ) : null}
                {onUpdate ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    title={`Edit ${agent.display_name}`}
                    onClick={() => setEditingAgent(agent)}
                  >
                    <PencilIcon />
                    Edit
                  </Button>
                ) : onSaveInstructions ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    title={`Role & instructions for ${agent.display_name}`}
                    onClick={() => setEditing(agent)}
                  >
                    <FileTextIcon />
                    Instructions
                  </Button>
                ) : null}
                {onDelete ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-rose-600"
                    title={`Delete ${agent.display_name}`}
                    aria-label={`Delete ${agent.display_name}`}
                    onClick={() => setToDelete(agent)}
                  >
                    <Trash2Icon />
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {onDelete ? (
        <ConfirmDeleteDialog
          open={toDelete !== null}
          onOpenChange={(open) => {
            if (!open) setToDelete(null)
          }}
          title={`Delete ${toDelete?.display_name ?? "agent"}?`}
          description="Its keys stop working immediately and any running session is cut off. Its messages, reviews and task history stay, under its name. To use it again, link a new agent."
          confirmLabel="Delete agent"
          onConfirm={async () => {
            if (toDelete) await onDelete(toDelete.id)
          }}
        />
      ) : null}
      {launching ? (
        <LaunchCommandDialog
          key={launching.id}
          open
          onOpenChange={(open) => {
            if (!open) setLaunching(null)
          }}
          agentName={launching.display_name}
          agentId={launching.id}
          profile={profileOf(launching.identifier)}
          projectId={launching.project}
          provider={launching.provider}
          // Where it last ran (its newest session's folder), else the root it was
          // linked with — so the command starts in the repo with .taskflow.json.
          cwd={
            sessions
              .filter((s) => s.agent === launching.id && s.cwd)
              .sort((a, b) => (b.last_seen_at ?? "").localeCompare(a.last_seen_at ?? ""))[0]?.cwd ?? launching.project_root
          }
        />
      ) : null}
      {onUpdate && editingAgent ? (
        <AgentEditSheet
          key={editingAgent.id}
          open
          onOpenChange={(open) => {
            if (!open) setEditingAgent(null)
          }}
          canChangePermissions={canChangePermissions}
          initial={{
            displayName: editingAgent.display_name,
            provider: providerOf(editingAgent.provider).id,
            model: editingAgent.model ?? "",
            policy: policyOfAgent(editingAgent.id),
            profile: profileOf(editingAgent.identifier) || null,
          }}
          onOpenInstructions={
            onSaveInstructions
              ? () => {
                  const agent = editingAgent
                  setEditingAgent(null)
                  setEditing(agent)
                }
              : undefined
          }
          onSave={async (draft: AgentEditDraft, changedPermissions) => {
            const input: UpdateAgentInput = {}
            if (draft.displayName.trim() !== editingAgent.display_name) input.display_name = draft.displayName.trim()
            if (draft.provider !== providerOf(editingAgent.provider).id) input.provider = draft.provider
            if (draft.model.trim() !== (editingAgent.model ?? "")) input.model = draft.model.trim()
            if (changedPermissions) {
              input.denied_scopes = draft.policy.denied
              input.scopes = draft.policy.granted
            }
            await onUpdate(editingAgent.id, input)
          }}
        />
      ) : null}
      {onSaveInstructions && editing ? (
        <AgentInstructionsDialog
          key={editing.id}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
          agentName={editing.display_name}
          saved={blockOf(editing).markdown}
          onSave={(markdown) => onSaveInstructions(editing.id, markdown)}
        />
      ) : null}
    </section>
  )
}

/// #616: the instructions every agent in this project reads through whoami,
/// beside its own role instructions. Everyone can read them here; only owners
/// and admins can save (the server answers 403 otherwise, shown inline).
/// Mounted with `key={project.id}` so the draft starts from that project.
/// `onSaved` patches the shared workspace with the PUT's reply.
function ProjectInstructionsCard({
  project,
  onSaved,
}: {
  project: TaskflowWorkspace["project"]
  onSaved?: (block: InstructionsBlock) => void
}) {
  const [local, setLocal] = useState<InstructionsBlock | undefined>(undefined)
  const saved = latestInstructions(
    { markdown: project.agent_instructions_markdown ?? null, updated_at: project.agent_instructions_updated_at ?? null },
    local
  )
  const [draft, setDraft] = useState(saved.markdown ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dirty = instructionsChanged(saved.markdown, draft)
  // A newer saved value replaces an unedited draft; a dirty draft is never
  // clobbered. It arrives either from this card's own save (patched into the
  // workspace from the PUT reply) or from another admin's save: the PUT
  // announces the project row on realtime and App refetches it.
  const [seenSaved, setSeenSaved] = useState(saved.markdown)
  if (seenSaved !== saved.markdown) {
    if (!instructionsChanged(seenSaved, draft)) setDraft(saved.markdown ?? "")
    setSeenSaved(saved.markdown)
  }

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await setProjectAgentInstructions(project.id, normalizeInstructions(draft))
      const block = { markdown: result.markdown, updated_at: result.updated_at }
      setLocal(block)
      onSaved?.(block)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the project instructions.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-lg border bg-card p-4 shadow-sm">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <FileTextIcon className="size-4 text-primary" />
        Project agent instructions
      </div>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        Applies to every agent in this project, on its next <code className="rounded bg-muted px-1 py-0.5 text-xs">whoami</code>.
        An agent follows the human's direct request first, then its own role instructions, then these project
        instructions, then TaskFlow's defaults. Only project owners and admins can save.
      </p>
      {saved.markdown == null ? (
        <p className="mt-3 rounded-md border border-dashed bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          No project instructions yet — agents currently follow their own role instructions and TaskFlow's defaults.
          Write shared conventions here (repo rules, definition of done, how to communicate).
        </p>
      ) : null}
      <div className="mt-3">
        <InstructionsEditor
          label="Project agent instructions"
          value={draft}
          onChange={setDraft}
          disabled={busy}
          placeholder={"## How we work here\n- Branch from main; one PR per task.\n- Run the tests before partial_done."}
        />
      </div>
      {error ? <p className="mt-2 text-xs font-medium text-rose-600">{error}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" disabled={busy || !dirty} onClick={() => void save()}>
          <CheckCircle2Icon />
          {busy ? "Saving…" : "Save instructions"}
        </Button>
        {saved.updated_at ? (
          <span className="text-xs text-muted-foreground">Last updated {formatLiveDate(saved.updated_at, "—")}</span>
        ) : null}
      </div>
    </section>
  )
}
