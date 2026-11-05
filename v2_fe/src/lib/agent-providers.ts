/// #1078: the coding-agent CLIs an agent can be labelled with. Mirrors
/// `backend/plugins/taskflow-agents/src/providers.rs` (the server validates).
/// Display and launch-command input only — never identity: a profile can run
/// under any CLI.

export type AgentProviderId = "claude-code" | "codex" | "gemini" | "opencode" | "other"

export type AgentProvider = {
  id: AgentProviderId
  label: string
  /// The command that starts this CLI in a terminal (#1036 builds on it).
  command: string
  /// Short monogram for the avatar badge.
  mark: string
}

export const AGENT_PROVIDERS: AgentProvider[] = [
  { id: "claude-code", label: "Claude Code", command: "claude", mark: "CC" },
  { id: "codex", label: "Codex", command: "codex", mark: "CX" },
  { id: "gemini", label: "Gemini CLI", command: "gemini", mark: "GM" },
  { id: "opencode", label: "OpenCode", command: "opencode", mark: "OC" },
  { id: "other", label: "Other", command: "", mark: "··" },
]

/// The provider for a stored value; unknown or unset reads as "other".
export function providerOf(stored: string | null | undefined): AgentProvider {
  return AGENT_PROVIDERS.find((p) => p.id === stored) ?? AGENT_PROVIDERS[AGENT_PROVIDERS.length - 1]
}
