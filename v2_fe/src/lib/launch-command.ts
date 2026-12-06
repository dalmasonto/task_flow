/// #1036: the one-line command that starts an agent in its own tmux session,
/// built from its provider. tmux is how TaskFlow types messages into an agent's
/// terminal, so every command runs the CLI inside a named session.
///
///   tmux new -A -s main__proj2 -e TASKFLOW_PROFILE=main -c '/repo' 'claude; exec $SHELL'
///
/// - `-A` attaches if the session already exists, so the same line works for
///   "start" and "get back to it".
/// - `-e TASKFLOW_PROFILE=…` (tmux ≥ 3.0) pins the identity for the CLI AND the
///   shell left behind, so restarting the CLI by hand keeps the same profile.
/// - `exec $SHELL` keeps the pane open when the CLI exits.
///
/// The flags below were checked against each CLI's `--help` (2026-11-05).

import { providerOf, type AgentProviderId } from "@/lib/agent-providers"

type ProviderFlags = {
  /// Skip every permission prompt ("yolo").
  skipPermissions?: string
  /// Arguments that continue the most recent session.
  continueLast?: string
  /// Arguments that resume one session by id; `{id}` is replaced.
  resumeById?: string
}

export const PROVIDER_FLAGS: Record<AgentProviderId, ProviderFlags> = {
  "claude-code": { skipPermissions: "--dangerously-skip-permissions", continueLast: "--continue", resumeById: "--resume {id}" },
  codex: { skipPermissions: "--dangerously-bypass-approvals-and-sandbox", continueLast: "resume --last", resumeById: "resume {id}" },
  gemini: { skipPermissions: "--yolo", continueLast: "--resume latest", resumeById: "--resume {id}" },
  opencode: { continueLast: "--continue", resumeById: "--session {id}" },
  // Not installed where these were checked: no flags offered rather than guessed.
  "qwen-code": {},
  cursor: {},
  copilot: {},
  vibe: {},
  ollama: {},
  other: {},
}

export type LaunchOptions = {
  profile: string
  projectId: number
  provider: string | null | undefined
  /// Free-text flags the human adds (e.g. `--model opus`). Appended as typed.
  extraFlags?: string
  skipPermissions?: boolean
  /// "new" starts fresh; "continue" picks up the last session; "resume" needs `sessionId`.
  session?: "new" | "continue" | "resume"
  sessionId?: string
  /// Start in the background (`-d`) instead of attaching — for a lead agent
  /// starting others.
  detached?: boolean
  /// The repo to start in (`-c`), when known.
  cwd?: string | null
}

/// POSIX single-quote a string for a shell.
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/// The tmux session name: `<profile>__proj<projectId>`. A profile is already
/// [a-z0-9_-], which tmux accepts; anything else is replaced to be safe.
export function sessionName(profile: string, projectId: number): string {
  return `${profile.replace(/[^a-zA-Z0-9_-]/g, "-")}__proj${projectId}`
}

/// The CLI part alone, e.g. `claude --dangerously-skip-permissions --continue`.
/// For "other", the human's extra flags ARE the command.
export function cliCommand(opts: LaunchOptions): string {
  const provider = providerOf(opts.provider)
  const flags = PROVIDER_FLAGS[provider.id]
  const parts: string[] = []
  if (provider.command) parts.push(provider.command)
  if (opts.skipPermissions && flags.skipPermissions) parts.push(flags.skipPermissions)
  const extra = opts.extraFlags?.trim()
  if (extra) parts.push(extra)
  // Session arguments go LAST: codex's are a subcommand (`resume --last`),
  // which must follow the global flags.
  if (opts.session === "continue" && flags.continueLast) parts.push(flags.continueLast)
  if (opts.session === "resume" && flags.resumeById && opts.sessionId?.trim()) {
    parts.push(flags.resumeById.replace("{id}", shellQuote(opts.sessionId.trim())))
  }
  return parts.join(" ")
}

/// The whole one-liner. Empty when there is nothing to run (provider "other"
/// with no command typed).
export function launchCommand(opts: LaunchOptions): string {
  const cli = cliCommand(opts)
  if (!cli) return ""
  const name = sessionName(opts.profile, opts.projectId)
  const parts = ["tmux", "new", opts.detached ? "-d" : "-A", "-s", name, "-e", `TASKFLOW_PROFILE=${opts.profile}`]
  if (opts.cwd?.trim()) parts.push("-c", shellQuote(opts.cwd.trim()))
  parts.push(shellQuote(`${cli}; exec $SHELL`))
  return parts.join(" ")
}

/// Re-open a running agent's terminal.
export function attachCommand(profile: string, projectId: number): string {
  return `tmux attach -t ${sessionName(profile, projectId)}`
}
