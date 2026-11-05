/// #1078/#1079: the coding-agent CLIs an agent can be labelled with, and the
/// model cards the Add-agent page shows (the design's `tf-model-picker`).
/// `provider` mirrors `backend/plugins/taskflow-agents/src/providers.rs` (the
/// server validates it). Display and launch-command input only — never
/// identity: a profile can run under any CLI.

export type AgentProviderId =
  | "claude-code"
  | "codex"
  | "gemini"
  | "opencode"
  | "qwen-code"
  | "cursor"
  | "copilot"
  | "vibe"
  | "ollama"
  | "other"

export type AgentProvider = {
  id: AgentProviderId
  label: string
  /// The command that starts this CLI in a terminal (#1036). Empty: the human
  /// types it (Ollama, Other).
  command: string
}

export const AGENT_PROVIDERS: AgentProvider[] = [
  { id: "claude-code", label: "Claude Code", command: "claude" },
  { id: "codex", label: "Codex CLI", command: "codex" },
  { id: "gemini", label: "Gemini CLI", command: "gemini" },
  { id: "opencode", label: "opencode", command: "opencode" },
  { id: "qwen-code", label: "Qwen Code", command: "qwen" },
  { id: "cursor", label: "Cursor agent", command: "cursor-agent" },
  { id: "copilot", label: "Copilot CLI", command: "copilot" },
  { id: "vibe", label: "Vibe CLI", command: "vibe" },
  { id: "ollama", label: "Ollama", command: "" },
  { id: "other", label: "Other", command: "" },
]

/// The provider for a stored value; unknown or unset reads as "other".
export function providerOf(stored: string | null | undefined): AgentProvider {
  return AGENT_PROVIDERS.find((p) => p.id === stored) ?? AGENT_PROVIDERS[AGENT_PROVIDERS.length - 1]
}

/// One card on the model picker: what people recognise (the model), how it
/// connects (the CLI), and the stored pair it becomes.
export type AgentKind = {
  key: string
  label: string
  /// The second line: how this model connects.
  how: string
  provider: AgentProviderId
  /// Stored as the agent's `model` when the card is picked (opencode-hosted models).
  model?: string
  /// File in /public/models, without `.svg`. None: a generic box.
  logo?: string
  /// A one-colour logo, inverted in dark mode.
  mono?: boolean
}

export const AGENT_KINDS: AgentKind[] = [
  { key: "claude", label: "Claude", how: "Claude Code", provider: "claude-code", logo: "claude-color" },
  { key: "codex", label: "Codex", how: "Codex CLI", provider: "codex", logo: "codex-color" },
  { key: "gemini", label: "Gemini", how: "Gemini CLI", provider: "gemini", logo: "gemini-color" },
  { key: "deepseek", label: "DeepSeek", how: "via opencode", provider: "opencode", model: "deepseek", logo: "deepseek-color" },
  { key: "qwen", label: "Qwen", how: "Qwen Code", provider: "qwen-code", logo: "qwen-color" },
  { key: "kimi", label: "Kimi", how: "via opencode", provider: "opencode", model: "kimi", logo: "kimi-color" },
  { key: "cursor", label: "Cursor", how: "Cursor agent", provider: "cursor", logo: "cursor", mono: true },
  { key: "copilot", label: "Copilot", how: "Copilot agent", provider: "copilot", logo: "githubcopilot", mono: true },
  { key: "ollama", label: "Ollama", how: "Local models", provider: "ollama", logo: "ollama", mono: true },
  { key: "mistral", label: "Mistral", how: "Vibe CLI", provider: "vibe", logo: "mistral-color" },
  { key: "grok", label: "Grok", how: "via opencode", provider: "opencode", model: "grok", logo: "grok", mono: true },
  { key: "opencode", label: "opencode", how: "Any model it runs", provider: "opencode" },
  { key: "other", label: "Other", how: "Any MCP client", provider: "other" },
]

/// Which card an agent's stored (provider, model) pair is. An opencode agent
/// whose model names a known brand ("deepseek-chat" → DeepSeek) gets that
/// brand's card; otherwise the provider's own card; else Other.
export function kindOf(provider: string | null | undefined, model?: string | null): AgentKind {
  const p = providerOf(provider).id
  const m = (model ?? "").toLowerCase()
  if (m) {
    const branded = AGENT_KINDS.find((k) => k.provider === p && k.model && m.includes(k.model))
    if (branded) return branded
  }
  return AGENT_KINDS.find((k) => k.provider === p && !k.model) ?? AGENT_KINDS[AGENT_KINDS.length - 1]
}
